## The object-store backend abstraction for the M8 publisher.
##
## The publisher never touches a filesystem or an S3 client directly; it speaks to
## an `ObjectStore` whose entire surface is key/value with one atomic primitive.
## Two backends implement it:
##
##   * `LocalObjectStore` — a directory on disk. Used by the publisher's tests and
##     by `blocktracer-publish --backend local` for a local `dist/` preview. Its
##     `putIfAbsent` is a genuine `O_EXCL` create, so the per-chain single-writer
##     lease is real, not advisory.
##   * `S3ObjectStore` — a thin wrapper over the `aws` CLI, targeting Cloudflare R2
##     (`--endpoint-url`) or any S3-compatible store. It is the real target for
##     blocktracer.org and is intentionally not exercised in the credential-free
##     test suite; every method is a single `aws` invocation.
##
## The contract each backend upholds:
##   - `exists` / `get` / `put` / `del` are ordinary key operations;
##   - `putIfAbsent` creates the key *iff* it does not already exist, atomically,
##     returning whether this caller won — the lease depends on this being a real
##     compare-and-set, which is why R2's `If-None-Match: *` is used rather than a
##     read-then-write;
##   - `list` enumerates keys under a prefix (used to reconstruct state and to scan).
##
## ── THE BULK RANKS, AND WHY THEY ARE A SEPARATE PAIR OF METHODS ────────────
##
## Everything above is per-object, and for the three primitives the storage model
## rests on — the `putIfAbsent` lease, the input-addressed byte compare, and the
## `current.json` flip — per-object is the point, not an accident. For the bulk
## content it is neither: `d/{chain}/block/**`, `d/{chain}/tx/**` and the
## `t/**` containers are immutable at their keys, so the ONLY questions the
## publisher asks of the store about them are "which of these keys exist" and
## "please hold these bytes at these keys". Both were being answered one `aws`
## process at a time.
##
## Measured on this machine against a local MinIO (2026-09-09): a publish of the
## 1693-object testnet tree spent its entire wall clock in process spawn and
## connection setup — the whole tree is 831,705 bytes, an average of 491 bytes an
## object, so there is no bandwidth in the number at all.
##
## `listMeta` and `putMany` are the two bulk answers:
##
##   * `listMeta` replaces N `head-object` round trips with one paginated
##     `list-objects-v2`. It is not merely faster, it is MORE consistent: N HEADs
##     interleaved with N PUTs see N different moments of the store, while one
##     listing is a single point in time — and the publisher takes it under the
##     lease, so no other writer can move the store underneath it.
##
##   * `putMany` stages hardlinks to the source files in a temp directory
##     mirroring the key layout and hands the directory to `aws s3 cp
##     --recursive`. `cp --recursive` and NOT `s3 sync` deliberately: sync brings
##     its own size/mtime comparison, which is not the input-addressed compare
##     the publisher just performed, and layering the two would mean neither is
##     the one that decides. The staging directory contains exactly the objects
##     the publisher decided to write, and `cp --recursive` writes all of them
##     unconditionally.
##
## Both default to the per-object loop on the base type, so `LocalObjectStore` —
## whose per-object path is a `write` syscall and already fast — is unchanged,
## and any future backend is correct before it is quick.
##
## THE BODIES ARE REAL FILES. `putIfAbsent`'s header below records what happened
## the last time a body on this path was not seekable; the staging directory
## keeps `putMany` on the same right side of that.

import std/[os, osproc, strutils, posix, times, streams, hashes, tables, json, md5,
            strtabs, sets, sequtils]

import ./cache_policy
import ./folder_listing

type
  StoredMeta* = object
    ## What a listing knows about an object without fetching it.
    etag*: string      ## ETag, quotes stripped. "" when the store did not say.
    size*: int64
    md5Known*: bool    ## the ETag is a plain single-part MD5, so it may be
                       ## compared against `getMD5` of local bytes. False for a
                       ## multipart ETag (`<hex>-<parts>`), which is an MD5 of
                       ## MD5s and means nothing to a whole-object compare.

  BulkItem* = object
    ## One object to upload, by the path that already holds its exact bytes —
    ## the publisher reads its tree from disk, so there is nothing to copy.
    key*: string
    srcPath*: string
    contentEncoding*: string
      ## ── THE OBJECT METADATA, AND IT IS WHY "PRE-COMPRESSED" IS REAL (CCP-6)
      ##
      ## `""` for every object this repository has ever published, and that is the
      ## default: the bytes at rest ARE the object and no header describes them.
      ##
      ## A non-empty value is the HTTP `Content-Encoding` the store must record AS
      ## METADATA ON THE OBJECT, so the bytes are compressed at rest AND
      ## transparent in the browser rather than one or the other. Set it and
      ## forget to store it and you have the worst of both: compressed bytes
      ## served as identity, which every consumer fails on and none can diagnose.
      ##
      ## `S3ObjectStore` records it (R2 and S3 both carry `Content-Encoding` per
      ## object). `LocalObjectStore` CANNOT and says so rather than dropping it
      ## silently — a directory has no per-file metadata, which is exactly why the
      ## Cloudflare Pages half of the delivery path needs a `_headers` rule and why
      ## that is `Chain-Delivery` DEL-1b's deliverable and not this one's.
    createOnly*: bool
      ## Write the object only if the key is still absent: an exclusive create
      ## (`O_CREAT | O_EXCL` locally, `put-object --if-none-match '*'` on S3/R2). The
      ## publisher sets it for `/t/**` containers and manifests, which are never
      ## overwritten: one that APPEARED in the store after the run read it back is
      ## not replaced, and `putMany` raises `ObjectAppearedError` naming it (SEC-962).

  ObjectAppearedError* = object of CatchableError
    ## A `createOnly` item whose key exists by the time it is written. `keys` names
    ## every such item of the call; none of them was overwritten.
    keys*: seq[string]

  ObjectListError* = object of CatchableError
    ## A listing that did not come to its end.

  ObjectStore* = ref object of RootObj

# --- the interface --------------------------------------------------------

method exists*(s: ObjectStore, key: string): bool {.base.} =
  raise newException(CatchableError, "ObjectStore.exists not implemented")

method get*(s: ObjectStore, key: string): tuple[data: string, ok: bool] {.base.} =
  raise newException(CatchableError, "ObjectStore.get not implemented")

type
  FetchOutcome* = enum
    ## ── WHY `get`'s BOOLEAN IS NOT ENOUGH, AND WHAT IT COST ────────────────
    ##
    ## `get` answers "did I come back with bytes", which folds two states that
    ## are opposites into one `false`: THE STORE SAID IT IS NOT THERE, and THE
    ## STORE DID NOT ANSWER. For most keys that fold is harmless — the caller
    ## retries or gives up either way.
    ##
    ## For `d/{chain}/current.json` it is not harmless, it is history loss, and
    ## it has happened. On 2026-10-14, run 38524448139 read the pointer of a
    ## chain holding 102,690 blocks, logged `resumed-from generation: (none)`,
    ## and published a fresh generation `1` built from the ~560-object fixture
    ## tree over the top of it. Nothing was deleted — both generations are
    ## still in the bucket — but the pointer stopped naming the full one, so
    ## the site serves the fixture. `readSyncState` had turned one unreadable
    ## read into `present: false`, and `present: false` is the publisher's
    ## word for "first go-live, there is nothing to resume from".
    ##
    ## A publisher is allowed to not know. It is not allowed to call not
    ## knowing an empty store. So the distinction gets a type, and the one
    ## caller for whom it decides whether a chain keeps its history reads it.
    foFound        ## the store answered and these are the bytes
    foAbsent       ## the store answered, and the key is NOT THERE
    foUnreadable   ## the store did not answer — NOTHING is known about the key

method fetch*(s: ObjectStore, key: string): tuple[data: string, outcome: FetchOutcome] {.base.} =
  ## `get` with the two meanings of its `false` kept apart. A backend that
  ## cannot tell them apart must say so by not implementing this, rather than
  ## by guessing — which is what the base method's raise is for.
  raise newException(CatchableError, "ObjectStore.fetch not implemented")

method fetchTagged*(s: ObjectStore, key: string):
    tuple[data: string, outcome: FetchOutcome, etag: string] {.base.} =
  ## `fetch`, plus the ETag the store holds for the bytes returned. It is the
  ## read half of a compare-and-set: `putIfMatch` below succeeds only while the
  ## stored object still carries this tag (Publishing-And-Caching §2.5, "the
  ## pointer is a compare-and-set").
  raise newException(CatchableError, "ObjectStore.fetchTagged not implemented")

method putIfMatch*(s: ObjectStore, key, data, etag: string): bool {.base.} =
  ## Write `data` only if the stored object's ETag is still `etag`. False means
  ## another writer replaced it since it was read (a lost race, never an error);
  ## every other failure raises. A writer that read the key as ABSENT uses
  ## `putIfAbsent` instead, which is the same compare-and-set against nothing.
  raise newException(CatchableError, "ObjectStore.putIfMatch not implemented")

method put*(s: ObjectStore, key, data: string) {.base.} =
  raise newException(CatchableError, "ObjectStore.put not implemented")

method supportsConditionalSwitch*(s: ObjectStore): bool {.base.} =
  ## Whether this origin can switch `d/{chain}/current.json` by compare-and-swap:
  ## `fetchTagged` returns the ETag of the bytes it read, and `putIfMatch` /
  ## `putIfAbsent` write only while the stored object still carries that tag (or is
  ## still absent), evaluated atomically by the origin. The publisher refuses an
  ## origin that answers false (Static-Site-Architecture.md §2.1a). An origin
  ## answers true only where its API documents that semantics.
  false

method originKind*(s: ObjectStore): string {.base.} =
  ## A name for this kind of origin, for messages.
  "an object store with no conditional write"

method putIfAbsent*(s: ObjectStore, key, data: string): bool {.base.} =
  ## Create `key` with `data` only if it does not exist. Returns true iff this
  ## caller created it. MUST be atomic — the single-writer lease relies on it.
  raise newException(CatchableError, "ObjectStore.putIfAbsent not implemented")

method del*(s: ObjectStore, key: string) {.base.} =
  raise newException(CatchableError, "ObjectStore.del not implemented")

method list*(s: ObjectStore, prefix: string): seq[string] {.base.} =
  ## Every key under `prefix`, all of them or an exception: "no key" means that the origin
  ## holds none.
  raise newException(CatchableError, "ObjectStore.list not implemented")

method listMeta*(s: ObjectStore, prefix: string): Table[string, StoredMeta] {.base.} =
  ## One shot: every key under `prefix` with whatever the store can say about it
  ## cheaply. The default is `list` with nothing known, which keeps every caller
  ## correct on a backend that has not specialised it — a store that reports no
  ## ETags simply never takes the hash fast path.
  result = initTable[string, StoredMeta]()
  for k in s.list(prefix):
    result[k] = StoredMeta(etag: "", size: -1, md5Known: false)

proc raiseAppeared*(keys: seq[string]) =
  ## Raise `ObjectAppearedError` for `keys` (none of them was written).
  var e = newException(ObjectAppearedError, $keys.len & " object(s) written create-only " &
    "already exist and were not overwritten: " & keys.join(", "))
  e.keys = keys
  raise e

method putMany*(s: ObjectStore, items: seq[BulkItem]) {.base.} =
  ## Write every item. MUST be all-or-raise: a caller that gets a return has the
  ## right to treat every key as present, because the next thing it does is flip
  ## a pointer that references them. A `createOnly` item whose key exists is not
  ## written, and the call raises `ObjectAppearedError` once the others are.
  var appeared: seq[string]
  for it in items:
    if it.createOnly:
      if not s.putIfAbsent(it.key, readFile(it.srcPath)): appeared.add it.key
    else:
      s.put(it.key, readFile(it.srcPath))
  if appeared.len > 0: raiseAppeared(appeared)

method listMetaMany*(s: ObjectStore, prefixes: seq[string]): Table[string, StoredMeta] {.base.} =
  ## `listMeta` over several prefixes, merged. A backend whose calls are expensive
  ## to start overrides this to run them concurrently; the answer is the same.
  result = initTable[string, StoredMeta]()
  for p in prefixes:
    for k, m in s.listMeta(p):
      result[k] = m

proc readBack*(store: ObjectStore, keys: HashSet[string],
               pauseMs = 1000): tuple[data: Table[string, string], unreadable: HashSet[string]] =
  ## The bytes of `keys` as the store returns them. One it cannot return is asked for three
  ## times in all, with one pause of `pauseMs` before each new round, however many are left.
  ## A key the store says it does not hold (it was listed, and is gone) is in neither.
  var left = toSeq(keys)
  for round in 1 .. 3:
    if round > 1: sleep(pauseMs)
    var again: seq[string]
    for k in left:
      let (data, outcome) = store.fetch(k)
      case outcome
      of foFound: result.data[k] = data
      of foAbsent: discard
      of foUnreadable: again.add k
    left = again
    if left.len == 0: return
  result.unreadable = left.toHashSet

method getMany*(s: ObjectStore, keys: seq[string]):
    Table[string, tuple[data: string, ok: bool]] {.base.} =
  ## `get` for every key, with `get`'s meaning per key: `ok` is false when the
  ## bytes did not come back, whatever the reason.
  result = initTable[string, tuple[data: string, ok: bool]]()
  for k in keys:
    result[k] = s.get(k)

# --- local filesystem backend --------------------------------------------

type
  LocalObjectStore* = ref object of ObjectStore
    root*: string   ## directory the keys are stored under
    headersRead: bool
    headersNoted: HashSet[string]   ## the paths `_headers` has a rule for

proc newLocalObjectStore*(root: string): LocalObjectStore =
  createDir root
  LocalObjectStore(root: root)

proc pathOf(s: LocalObjectStore, key: string): string = s.root / key
proc localPath*(s: LocalObjectStore, key: string): string = s.root / key

method supportsConditionalSwitch*(s: LocalObjectStore): bool =
  ## A directory: `putIfMatch` compares the MD5 of the stored bytes under an
  ## `O_EXCL` side file and `putIfAbsent` is an `O_CREAT | O_EXCL` create, so
  ## two processes on this host cannot both pass the compare.
  true

method originKind*(s: LocalObjectStore): string = "a local directory"
  ## The file a key lives in, for a signal handler that may only `unlink`.

method exists*(s: LocalObjectStore, key: string): bool =
  fileExists(s.pathOf(key))

method get*(s: LocalObjectStore, key: string): tuple[data: string, ok: bool] =
  let p = s.pathOf(key)
  if not fileExists(p): return ("", false)
  (readFile(p), true)

method fetch*(s: LocalObjectStore, key: string): tuple[data: string, outcome: FetchOutcome] =
  ## A directory can answer the question directly: the path is there or it is
  ## not, and a `readFile` that throws over a path that EXISTS is the third
  ## state — a permission, a device error, a file being written — never
  ## absence.
  let p = s.pathOf(key)
  if not fileExists(p): return ("", foAbsent)
  try:
    (readFile(p), foFound)
  except CatchableError:
    ("", foUnreadable)

proc noteHeaders(s: LocalObjectStore, key: string, contentEncoding = "") =
  ## Record what the object is served with in `_headers`, once it is written: its
  ## `cacheControlFor`, once for each key, and its encoding. Appended, never rewritten, so
  ## no earlier rule is lost. `putMany` below says why the file exists.
  let hp = s.root / "_headers"
  if not s.headersRead:
    s.headersRead = true
    if fileExists(hp):
      for line in lines(hp):
        if line.startsWith("/"): s.headersNoted.incl line
  let cc = cacheControlFor(key)
  let path = "/" & key.strip(chars = {'/'})
  if cc.len == 0 and contentEncoding.len == 0: return
  if s.headersNoted.containsOrIncl(path) and contentEncoding.len == 0: return
  var rule = path & "\n"
  if contentEncoding.len > 0: rule.add "  Content-Encoding: " & contentEncoding & "\n"
  if cc.len > 0: rule.add "  Cache-Control: " & cc & "\n"
  let f = open(hp, fmAppend)
  defer: f.close()
  f.write rule

method put*(s: LocalObjectStore, key, data: string) =
  ## Atomic replace: write a sibling temp then rename over the target, so a reader
  ## never sees a half-written object (matters most for the `current.json` flip).
  let p = s.pathOf(key)
  createDir parentDir(p)
  let tmp = p & ".tmp." & $getpid() & "." & $epochTime().int64
  writeFile(tmp, data)
  moveFile(tmp, p)
  s.noteHeaders(key)

method fetchTagged*(s: LocalObjectStore, key: string):
    tuple[data: string, outcome: FetchOutcome, etag: string] =
  ## A directory has no ETags, so the tag is the MD5 of the bytes — which is what
  ## a single-part S3/R2 PUT reports too.
  let (data, outcome) = s.fetch(key)
  (data, outcome, (if outcome == foFound: getMD5(data) else: ""))

method putIfMatch*(s: LocalObjectStore, key, data, etag: string): bool =
  ## Serialised by an `O_EXCL` side file so two processes cannot both pass the
  ## compare; the write itself is the same rename `put` does.
  let p = s.pathOf(key)
  createDir parentDir(p)
  let lock = p & ".cas-lock"
  var fd: cint = -1
  for _ in 0 ..< 200:
    fd = posix.open(lock.cstring, O_CREAT or O_EXCL or O_WRONLY, 0o644)
    if fd >= 0: break
    sleep 5
  if fd < 0:
    raise newException(CatchableError, "putIfMatch: cannot take " & lock)
  discard posix.close(fd)
  defer: removeFile(lock)
  if not fileExists(p) or getMD5(readFile(p)) != etag: return false
  s.put(key, data)
  true

method putIfAbsent*(s: LocalObjectStore, key, data: string): bool =
  ## Genuine atomic create via `O_CREAT | O_EXCL`; loses the race → false.
  let p = s.pathOf(key)
  createDir parentDir(p)
  let fd = posix.open(p.cstring, O_CREAT or O_EXCL or O_WRONLY, 0o644)
  if fd < 0:
    return false            # EEXIST (or a real error; treated as "not ours")
  if data.len > 0:
    discard posix.write(fd, data.cstring, data.len)
  discard posix.close(fd)
  s.noteHeaders(key)
  true

method putMany*(s: LocalObjectStore, items: seq[BulkItem]) =
  ## The per-object loop the base type already does — PLUS a refusal, which is the
  ## whole reason this override exists (CCP-6).
  ##
  ## A DIRECTORY HAS NO PER-FILE METADATA, so this backend cannot record a
  ## `Content-Encoding`. The base implementation would have written the compressed
  ## bytes and silently dropped the header, producing the one state that is worse
  ## than either choice: an object that is compressed at rest and advertised as
  ## identity. A browser fetching it gets bytes it will not decompress, every kit
  ## gets bytes it cannot parse, and nothing anywhere says why.
  ##
  ## IT NO LONGER REFUSES, AND THE REMEDY IT NAMED IS WHY. The paragraph above
  ## said the fix "is the Cloudflare Pages `_headers` rule that makes a static
  ## directory able to advertise an encoding, which is `Chain-Delivery` DEL-1b's
  ## deliverable. Until that exists, a pre-compressed publish targets the S3/R2
  ## backend." That left `--backend local` unable to represent a brotli tree at
  ## all, so `publish-r2.yml`'s DRY RUN — the only way to exercise the publisher
  ## without writing to production — failed the moment the exporter started
  ## pre-compressing:
  ##
  ##   objectstore.nim(200) putMany
  ##   Error: LocalObjectStore cannot store a Content-Encoding …
  ##
  ## A dry run that cannot represent the thing being published is not a dry run.
  ## So this writes the `_headers` file: the bytes go down compressed and the
  ## directory carries, beside them, the one artefact a static host reads to
  ## advertise them. The refusal remains for the case it was really about — a
  ## tree that is compressed and says nothing — because `_headers` is written
  ## from the same loop and cannot be forgotten.
  ##
  ## THE FORMAT IS CLOUDFLARE PAGES', and it is not a choice: a path line at
  ## column zero followed by indented `Header: value` lines. Netlify reads the
  ## same shape. Writing our own would make the file useless to the one consumer
  ## that would read it.
  var appeared: seq[string]
  for it in items:
    if it.createOnly:
      # An exclusive create (`putIfAbsent`, O_EXCL): a key that exists now is not
      # replaced, and is reported once the rest are written.
      if not s.putIfAbsent(it.key, readFile(it.srcPath)):
        appeared.add it.key
        continue
    else:
      s.put(it.key, readFile(it.srcPath))
    if it.contentEncoding.len > 0: s.noteHeaders(it.key, it.contentEncoding)
  if appeared.len > 0: raiseAppeared(appeared)

method del*(s: LocalObjectStore, key: string) =
  let p = s.pathOf(key)
  if fileExists(p): removeFile(p)

method list*(s: LocalObjectStore, prefix: string): seq[string] =
  ## Walks only the directory the prefix lies in, so a scoped listing costs what
  ## it scopes to rather than the whole store each time. A folder that cannot be listed
  ## raises, and what is not a regular file (a link, say) is a key by its own name.
  let i = prefix.rfind('/')
  let at = if i < 0: "" else: prefix[0 ..< i]
  var above = s.root
  for part in at.split('/'):
    if isAbsent(above): return
    above = above / part
  if isAbsent(above): return
  try:
    if at.len > 0 and entryKind(above) != ekFolder:
      raise newException(ObjectListError, "cannot list '" & prefix & "': " & at & " is not a folder")
    for (path, _) in everythingBelow(above):
      let rel = (if at.len > 0: at & "/" & path else: path)
      if rel.startsWith(prefix) and not rel.endsWith(".cas-lock"): result.add rel
  except OSError as e:
    raise newException(ObjectListError, "cannot list '" & prefix & "': " & e.msg)

method listMeta*(s: LocalObjectStore, prefix: string): Table[string, StoredMeta] =
  ## `list`, without what no reader gets: a link that leads nowhere is not an object that
  ## is present.
  result = initTable[string, StoredMeta]()
  for k in s.list(prefix):
    if s.exists(k): result[k] = StoredMeta(etag: "", size: -1, md5Known: false)

# --- S3 / R2 backend (thin `aws` CLI wrapper) ----------------------------

type
  S3ObjectStore* = ref object of ObjectStore
    bucket*: string
    prefix*: string        ## optional key prefix inside the bucket
    endpoint*: string      ## R2: https://<account>.r2.cloudflarestorage.com ; "" => AWS
    awsBin*: string        ## defaults to "aws"
    parallelism*: int      ## `aws` processes `listMetaMany`/`getMany` run at once
    transferConcurrency*: int
      ## requests ONE `aws s3 cp --recursive` keeps in flight (the CLI's
      ## `s3.max_concurrent_requests`, whose default is 10)

  # ── WHAT A WHOLE-SITE PUBLISH COST, AND WHERE IT WENT ─────────────────────
  #
  # Run 47370444679 (promotion #123, 2026-12-04) published a 21,165-file site
  # tree into an EMPTY bucket and was cancelled after 3 h 49 min in the Publish
  # step having printed nothing. The transfer was never the cost: every `aws`
  # call is a fresh CLI process (~0.3 s on a local MinIO, more against R2), and
  # the publisher made one such call PER FILE before uploading anything —
  # `listingPrefixes` listed every directory holding fewer than 8 tree keys key
  # by key, and a static site is ~20,000 directories of one `index.html` each.
  # The post-upload confirmation would then have paid the same again.
  #
  # So: the listing is coarsened to a bounded number of prefixes (publisher.nim,
  # `listingPrefixes`), the prefixes that remain are listed concurrently here,
  # the byte compares that must stay byte compares are fetched concurrently, and
  # the bulk transfer keeps more requests in flight. Nothing about WHICH objects
  # are compared, skipped or written changes.

proc newS3ObjectStore*(bucket: string, prefix = "", endpoint = "",
                       awsBin = "aws", parallelism = 16,
                       transferConcurrency = 64): S3ObjectStore =
  S3ObjectStore(bucket: bucket, prefix: prefix, endpoint: endpoint, awsBin: awsBin,
                parallelism: max(1, parallelism),
                transferConcurrency: max(1, transferConcurrency))

method supportsConditionalSwitch*(s: S3ObjectStore): bool =
  ## S3 and R2 both evaluate `If-Match` / `If-None-Match` on PutObject atomically:
  ## a stale ETag or an existing key answers 412 PreconditionFailed, and S3 answers
  ## a concurrent conditional write with 409 (`putIfMatch` takes both as a lost
  ## race). Amazon S3: https://docs.aws.amazon.com/AmazonS3/latest/userguide/conditional-writes.html
  ## ("If the ETag doesn't match, the write operation fails with a 412 Precondition
  ## Failed response"). Cloudflare R2: https://developers.cloudflare.com/r2/api/s3/api/
  ## (PutObject supports If-Match and If-None-Match; "The conditional headers on
  ## PutObject ... are evaluated atomically").
  true

method originKind*(s: S3ObjectStore): string = "an S3-compatible object store"

proc fullKey(s: S3ObjectStore, key: string): string =
  if s.prefix.len > 0: s.prefix.strip(chars = {'/'}) & "/" & key else: key

proc endpointArgs(s: S3ObjectStore): seq[string] =
  if s.endpoint.len > 0: @["--endpoint-url", s.endpoint] else: @[]

proc run(s: S3ObjectStore, args: seq[string], input = "",
         env: StringTableRef = nil): tuple[output: string, code: int] =
  ## Run `aws <args>` capturing stdout; feed `input` on stdin when given.
  let p = startProcess(s.awsBin, args = args, env = env,
                       options = {poUsePath, poStdErrToStdOut})
  if input.len > 0:
    p.inputStream.write(input)
  p.inputStream.close()
  let outp = p.outputStream.readAll()
  let code = p.waitForExit()
  p.close()
  (outp, code)

proc runBytes(s: S3ObjectStore, args: seq[string]):
    tuple[output: string, code: int] =
  ## `run`, but stdout is the OBJECT'S BYTES and stderr is kept out of them.
  ##
  ## `run` sets `poStdErrToStdOut` so a failing call's diagnostic lands in the
  ## string a caller can put in an exception. That is right for `put` and
  ## `head-object`, whose stdout nobody keeps, and wrong for `get`, whose stdout
  ## IS the object: any line the CLI writes to stderr on a successful transfer
  ## would be spliced into the middle of a `trace.ct`. The publisher re-reads
  ## exactly those objects to compare them against a manifest's
  ## `container.hash`, so a splice is not a download bug — it is a determinism
  ## incident against a container that is in fact byte-identical, and the
  ## publisher's response to one is to refuse the write.
  let p = startProcess(s.awsBin, args = args, options = {poUsePath})
  p.inputStream.close()
  let outp = p.outputStream.readAll()
  let code = p.waitForExit()
  p.close()
  (outp, code)

proc isPreconditionFailure*(outp: string): bool =
  ## Did an `--if-none-match '*'` PUT fail because ANOTHER WRITER ALREADY HOLDS THE
  ## KEY — as opposed to failing for any of the reasons that are real errors?
  ##
  ## `putIfAbsent` is the only compare-and-set in the system and the whole lease
  ## rests on this answer. A false positive reports an empty bucket, a bad
  ## credential or a rejected argument list as contention, and the publisher then
  ## WAITS for a lease nobody holds; a false negative raises on a legitimate CAS
  ## loss and fails a publish that should simply have yielded.
  ##
  ## ## Why it is anchored and not a substring
  ##
  ## This was `"PreconditionFailed" in outp or "412" in outp`, over a string that is
  ## MERGED stdout+stderr (`run` sets `poStdErrToStdOut`) and therefore carries the
  ## CLI's whole diagnostic, including the `RequestId` / `HostId` pair S3 prints for
  ## every failure. Those are hex, and `412` appears in an arbitrary hex identifier
  ## often enough to be an operational certainty rather than a curiosity — so a
  ## credential or bucket error became "another writer won the race", which is the
  ## exact misdiagnosis this function's own header records having removed once
  ## already for `/dev/stdin`.
  ##
  ## The two spellings matched are the CLI's own:
  ##
  ##   AWS CLI v2   `An error occurred (PreconditionFailed) when calling the
  ##                PutObject operation: At least one of the pre-conditions …`
  ##   status-only  `… HTTP 412 …`, which some S3-compatible stores report instead
  ##
  ## Neither can be produced by a hex identifier, and both are the error CODE
  ## rather than a word that also appears in prose about preconditions.
  "(PreconditionFailed)" in outp or "HTTP 412" in outp

proc isNotFound*(outp: string): bool =
  ## Did a call fail BECAUSE THE KEY IS NOT THERE — as opposed to failing for
  ## any of the reasons that leave the key's existence unknown?
  ##
  ## Anchored exactly the way `isPreconditionFailure` above is, and for the
  ## same reason: this runs over a MERGED stdout+stderr string carrying the
  ## CLI's whole diagnostic, including the hex `RequestId`/`HostId` pair, in
  ## which a bare `404` turns up by chance. Both spellings matched are the
  ## error CODE in parentheses, which a hex identifier cannot produce:
  ##
  ##   AWS CLI v2   `An error occurred (404) when calling the HeadObject
  ##                operation: Not Found`
  ##   R2 / others  `An error occurred (NoSuchKey) when calling the GetObject
  ##                operation: The specified key does not exist.`
  ##
  ## The prose halves ("Not Found", "does not exist") are deliberately NOT
  ## matched: they appear in sentences about other failures too, and a false
  ## positive here is the one this module's `FetchOutcome` exists to prevent —
  ## a throttle or a credential error read as an empty chain.
  "(404)" in outp or "(NoSuchKey)" in outp

method exists*(s: S3ObjectStore, key: string): bool =
  let (_, code) = s.run(@["s3api", "head-object", "--bucket", s.bucket,
    "--key", s.fullKey(key)] & s.endpointArgs())
  code == 0

method get*(s: S3ObjectStore, key: string): tuple[data: string, ok: bool] =
  let (outp, code) = s.runBytes(@["s3", "cp",
    "s3://" & s.bucket & "/" & s.fullKey(key), "-"] & s.endpointArgs())
  if code != 0: return ("", false)
  (outp, true)

method fetch*(s: S3ObjectStore, key: string): tuple[data: string, outcome: FetchOutcome] =
  ## TWO CALLS ON THE FAILING PATH, AND ONLY ON THE FAILING PATH.
  ##
  ## The transfer itself has to go through `runBytes`, which keeps stderr OUT
  ## of stdout — its own header says why, and splicing a CLI progress line
  ## into a `trace.ct` is not a trade worth making for a diagnostic. So when
  ## the transfer fails there is nothing to read but an exit code, and an exit
  ## code is precisely the signal that cannot tell 404 from throttled.
  ##
  ## `head-object` can: it goes through `run`, whose `poStdErrToStdOut` keeps
  ## the diagnostic. It is asked only after a failure, so the ordinary read
  ## costs exactly what it did before.
  ##
  ## Note the order of the answers. A `head-object` that SUCCEEDS over a key
  ## whose GET just failed is the clearest `foUnreadable` there is: the object
  ## is demonstrably there and we still did not get it. Only a head-object
  ## that failed with the key's own absence is `foAbsent`; anything else —
  ## a 503, a credential, a network — leaves the key unknown.
  let (outp, code) = s.runBytes(@["s3", "cp",
    "s3://" & s.bucket & "/" & s.fullKey(key), "-"] & s.endpointArgs())
  if code == 0: return (outp, foFound)
  let (head, headCode) = s.run(@["s3api", "head-object", "--bucket", s.bucket,
    "--key", s.fullKey(key)] & s.endpointArgs())
  if headCode == 0: return ("", foUnreadable)
  if isNotFound(head): return ("", foAbsent)
  ("", foUnreadable)

proc cacheControlArgs(key: string): seq[string] =
  ## The `--cache-control` of every request that writes `key`, or nothing.
  let cc = cacheControlFor(key)
  if cc.len > 0: @["--cache-control", cc] else: @[]

method put*(s: S3ObjectStore, key, data: string) =
  let (outp, code) = s.run(@["s3", "cp", "-",
    "s3://" & s.bucket & "/" & s.fullKey(key)] & cacheControlArgs(key) & s.endpointArgs(), input = data)
  if code != 0:
    raise newException(CatchableError, "aws s3 cp failed for " & key & ": " & outp)

method putIfAbsent*(s: S3ObjectStore, key, data: string): bool =
  ## R2/S3 conditional create: `put-object --if-none-match '*'` succeeds only when
  ## the key is absent, returning 412 (PreconditionFailed) otherwise — a real
  ## compare-and-set, so the lease is safe across machines.
  ##
  ## ── THE BODY IS A TEMP FILE AND NOT `/dev/stdin`, AND THAT IS THE WHOLE ────
  ##
  ## This used to pipe `data` into `aws s3api put-object --body /dev/stdin`. It
  ## could never succeed. `--body` is a *blob* parameter, and botocore resolves a
  ## blob by opening the path and SEEKING it to size the payload; `/dev/stdin`
  ## attached to a pipe is not seekable, so the CLI fails during argument
  ## parsing — before a request is made — with
  ##
  ##     Error parsing parameter '--body': Blob values must be a path to a file.
  ##
  ## and exits 255. `code == 0` was then false for every call, on every store, in
  ## every state. Measured against a local MinIO on 2026-09-09: an EMPTY bucket,
  ## a fresh key, and `putIfAbsent` returned false — which `publisher.nim` turns
  ## into `chain 'aztec-testnet' is locked by another publisher (lease held)`.
  ## That is the first thing anyone pointing this backend at R2 would have seen,
  ## and the message names the one cause that was not true.
  ##
  ## It was invisible because it is unreachable from the test suite:
  ## `tests/tpublish.nim` drives `LocalObjectStore` only, whose `putIfAbsent` is
  ## a genuine `O_EXCL` and works. The S3 backend's own header says it "is
  ## intentionally not exercised in the credential-free test suite" — true, and
  ## it meant the only conditional-create in the system had never run.
  ##
  ## A 412 IS NOT AN ERROR AND EVERY OTHER FAILURE IS. Collapsing both into
  ## `false` is how a broken client came to read as a contended lease, so the two
  ## are separated here: PreconditionFailed means another writer holds it, and
  ## anything else — a bad credential, a missing bucket, a CLI that rejects the
  ## arguments — raises with the CLI's own words rather than being reported as
  ## contention.
  let tmp = getTempDir() / "bt-put-" & $getpid() & "-" & $epochTime().int64 & "-" &
            $(cast[uint](key.hash) mod 1_000_000'u)
  writeFile(tmp, data)
  defer: removeFile(tmp)
  let (outp, code) = s.run(@["s3api", "put-object", "--bucket", s.bucket,
    "--key", s.fullKey(key), "--if-none-match", "*",
    "--body", tmp] & cacheControlArgs(key) & s.endpointArgs())
  if code == 0: return true
  # ── AND THE DISCRIMINATOR MUST NOT BE A BARE SUBSTRING ─────────────────────
  #
  # This read `"PreconditionFailed" in outp or "412" in outp`, and the second half
  # reintroduced the very misdiagnosis the paragraph above removes. `run` sets
  # `poStdErrToStdOut`, so `outp` is merged stdout+stderr — which on a failure is
  # the AWS CLI's whole diagnostic, including the request identifiers it prints for
  # a support ticket. Any `RequestId` or `HostId` containing the three characters
  # `412` — a 1-in-~250 accident per identifier, on a string this store emits for
  # every failure — turns "your credentials are wrong" or "that bucket does not
  # exist" into "another writer won the CAS race", which is the single false signal
  # this function was rewritten to stop producing. A lease that is reported as held
  # is waited for, so the operator sees a hang rather than the error.
  #
  # The CLI's own shapes are matched instead. AWS CLI v2 prints the error code
  # parenthesised — `An error occurred (PreconditionFailed) when calling the
  # PutObject operation: …` — and an S3-compatible store that reports the status
  # numerically writes `HTTP 412`. Both are anchored spellings that cannot be
  # produced by a hex identifier.
  #
  # IT IS A NAMED PROC so it can be driven from `tests/tpublish.nim`. The S3 backend
  # itself is unreachable from the credential-free suite — that is what let the
  # `/dev/stdin` defect live — and this rule is the half of it that is pure. A
  # discriminator only reachable through a network call is a discriminator with no
  # test, which is how the substring got here.
  if isPreconditionFailure(outp):
    return false                # another writer created it first — a real CAS loss
  raise newException(CatchableError,
    "aws s3api put-object --if-none-match failed for " & key &
    " (exit " & $code & "): " & outp.strip())

method fetchTagged*(s: S3ObjectStore, key: string):
    tuple[data: string, outcome: FetchOutcome, etag: string] =
  ## `get-object` writes the body to a file and prints the response metadata,
  ## ETag included, as JSON on stdout — so body and tag come from ONE response
  ## and cannot describe two different versions of the object.
  let tmp = getTempDir() / "bt-get-" & $getpid() & "-" & $epochTime().int64 & "-" &
            $(cast[uint](key.hash) mod 1_000_000'u)
  defer:
    if fileExists(tmp): removeFile(tmp)
  let (outp, code) = s.runBytes(@["s3api", "get-object", "--bucket", s.bucket,
    "--key", s.fullKey(key), tmp] & s.endpointArgs())
  if code == 0:
    var etag = ""
    try: etag = parseJson(outp){"ETag"}.getStr.strip(chars = {'"'})
    except CatchableError: discard
    if etag.len == 0:
      # Without the tag there is no compare-and-set, and a pointer flip that
      # cannot be conditional must not pretend to be.
      return ("", foUnreadable, "")
    return (readFile(tmp), foFound, etag)
  let (head, headCode) = s.run(@["s3api", "head-object", "--bucket", s.bucket,
    "--key", s.fullKey(key)] & s.endpointArgs())
  if headCode == 0: return ("", foUnreadable, "")
  if isNotFound(head): return ("", foAbsent, "")
  ("", foUnreadable, "")

method putIfMatch*(s: S3ObjectStore, key, data, etag: string): bool =
  ## `put-object --if-match`. R2 and S3 both answer a stale tag with 412
  ## PreconditionFailed; S3 answers a concurrent conditional write with 409
  ## ConditionalRequestConflict. Both are a lost race. Anything else raises, for
  ## the reasons `putIfAbsent` gives.
  let tmp = getTempDir() / "bt-put-" & $getpid() & "-" & $epochTime().int64 & "-" &
            $(cast[uint](key.hash) mod 1_000_000'u)
  writeFile(tmp, data)
  defer: removeFile(tmp)
  let (outp, code) = s.run(@["s3api", "put-object", "--bucket", s.bucket,
    "--key", s.fullKey(key), "--if-match", "\"" & etag & "\"",
    "--body", tmp] & cacheControlArgs(key) & s.endpointArgs())
  if code == 0: return true
  if isPreconditionFailure(outp) or "(ConditionalRequestConflict)" in outp:
    return false
  raise newException(CatchableError,
    "aws s3api put-object --if-match failed for " & key &
    " (exit " & $code & "): " & outp.strip())

proc deleteArgv*(s: S3ObjectStore, key: string): seq[string] =
  ## The exact `aws` invocation `del` runs, for a caller that must issue it from
  ## a signal handler and therefore builds it in advance.
  @[s.awsBin, "s3api", "delete-object", "--bucket", s.bucket,
    "--key", s.fullKey(key)] & s.endpointArgs()

method del*(s: S3ObjectStore, key: string) =
  discard s.run(@["s3api", "delete-object", "--bucket", s.bucket,
    "--key", s.fullKey(key)] & s.endpointArgs())

proc stripPrefix(s: S3ObjectStore, t: string): string =
  if s.prefix.len > 0 and t.startsWith(s.prefix.strip(chars = {'/'}) & "/"):
    t[(s.prefix.strip(chars = {'/'}).len + 1) .. ^1]
  else:
    t

method listMeta*(s: S3ObjectStore, prefix: string): Table[string, StoredMeta] =
  ## ONE `list-objects-v2` in place of one `head-object` per key.
  ##
  ## The CLI paginates this call itself and merges the pages before applying
  ## `--query`, so the result is the whole prefix however many thousand keys it
  ## holds, in a single process with a single TLS handshake. `--output text`
  ## emits one tab-separated row per object; S3 keys may not contain a tab or a
  ## newline, so the split is unambiguous.
  ##
  ## An ETag is trusted as an MD5 only when it has no `-<parts>` suffix. A
  ## multipart ETag is an MD5 of the part MD5s and comparing it to the MD5 of the
  ## whole object would report every large object as changed — safe (it can only
  ## over-report a difference, never claim a false match) but pointlessly slow,
  ## so it is marked unknown and the caller falls back to reading the bytes.
  result = initTable[string, StoredMeta]()
  let (outp, code) = s.run(@["s3api", "list-objects-v2", "--bucket", s.bucket,
    "--prefix", s.fullKey(prefix), "--query", "Contents[].[Key,ETag,Size]",
    "--output", "text"] & s.endpointArgs())
  if code != 0: return
  for line in outp.splitLines():
    let ln = line.strip()
    if ln.len == 0 or ln == "None": continue
    let f = ln.split('\t')
    if f.len < 3: continue
    let etag = f[1].strip().strip(chars = {'"'})
    var size: int64 = -1
    try: size = parseBiggestInt(f[2].strip()) except CatchableError: discard
    result[s.stripPrefix(f[0].strip())] =
      StoredMeta(etag: etag, size: size,
                 md5Known: etag.len == 32 and '-' notin etag)

# --- concurrency: many `aws` processes at once, none of them on a pipe --------

proc runPool*(s: S3ObjectStore, argvs: seq[seq[string]], outFiles: seq[string]): seq[int] =
  ## Run each `aws <argv>` with its stdout in `outFiles[i]` and its stderr in
  ## `outFiles[i] & ".err"`, at most `s.parallelism` at a time. Returns each exit
  ## code, in input order.
  ##
  ## FILES AND NOT PIPES, because several children write at once: a pipe nobody is
  ## reading fills at 64 KiB and its writer blocks, so a pool that drains one child
  ## at a time deadlocks on the first listing larger than that. A shell redirect
  ## cannot block. The argv is quoted word by word, so no key reaches the shell as
  ## anything but one argument.
  doAssert argvs.len == outFiles.len
  result = newSeq[int](argvs.len)
  var running: seq[tuple[i: int, p: Process]]
  var next = 0
  while next < argvs.len or running.len > 0:
    while next < argvs.len and running.len < s.parallelism:
      let cmd = quoteShellCommand(@[s.awsBin] & argvs[next]) &
                " >" & quoteShell(outFiles[next]) & " 2>" & quoteShell(outFiles[next] & ".err")
      running.add (next, startProcess("/bin/sh", args = ["-c", cmd],
                                      options = {poParentStreams}))
      inc next
    var i = 0
    var reaped = false
    while i < running.len:
      let code = running[i].p.peekExitCode()
      if code != -1:
        result[running[i].i] = code
        running[i].p.close()
        running.del i
        reaped = true
      else:
        inc i
    if not reaped: sleep 5

proc poolDir(s: S3ObjectStore, what: string): string =
  result = getTempDir() / "bt-" & what & "-" & $getpid() & "-" & $epochTime().int64 &
           "-" & $(cast[uint](what.hash xor s.bucket.hash) mod 1_000_000'u)
  createDir result

proc parseListing(s: S3ObjectStore, outp: string, into: var Table[string, StoredMeta]) =
  for line in outp.splitLines():
    let ln = line.strip()
    if ln.len == 0 or ln == "None": continue
    let f = ln.split('\t')
    if f.len < 3: continue
    let etag = f[1].strip().strip(chars = {'"'})
    var size: int64 = -1
    try: size = parseBiggestInt(f[2].strip()) except CatchableError: discard
    into[s.stripPrefix(f[0].strip())] =
      StoredMeta(etag: etag, size: size, md5Known: etag.len == 32 and '-' notin etag)

proc listArgv(s: S3ObjectStore, prefix: string): seq[string] =
  @["s3api", "list-objects-v2", "--bucket", s.bucket,
    "--prefix", s.fullKey(prefix), "--query", "Contents[].[Key,ETag,Size]",
    "--output", "text"] & s.endpointArgs()

method listMetaMany*(s: S3ObjectStore, prefixes: seq[string]): Table[string, StoredMeta] =
  ## Every prefix's listing, concurrently. One that fails RAISES, where `listMeta`
  ## returns empty: an unanswered listing read as "nothing stored" re-uploads what
  ## is there (harmless) but also confirms nothing after an upload (not harmless),
  ## and the caller cannot tell the two apart.
  result = initTable[string, StoredMeta]()
  if prefixes.len == 0: return
  let dir = s.poolDir("list")
  defer: removeDir dir
  var argvs: seq[seq[string]]
  var outs: seq[string]
  for i, p in prefixes:
    argvs.add s.listArgv(p)
    outs.add dir / $i
  let codes = s.runPool(argvs, outs)
  for i, p in prefixes:
    if codes[i] != 0:
      raise newException(CatchableError, "aws s3api list-objects-v2 failed for prefix '" &
        p & "' (exit " & $codes[i] & "): " & readFile(outs[i] & ".err").strip())
    s.parseListing(readFile(outs[i]), result)

method list*(s: S3ObjectStore, prefix: string): seq[string] =
  ## PAGE BY PAGE, to the page that says it is the last one. Anything else raises. JSON
  ## keeps a space in a key apart from the space between two.
  let dir = s.poolDir("keys")
  defer: removeDir dir
  proc fail(why: string) =
    raise newException(ObjectListError, "cannot list '" & prefix & "' of the bucket: " & why)
  var token = ""
  while true:
    var argv = @["s3api", "list-objects-v2", "--no-paginate", "--bucket", s.bucket,
      "--prefix", s.fullKey(prefix), "--output", "json", "--query",
      "{keys: Contents[].Key, truncated: IsTruncated, next: NextContinuationToken}"]
    if token.len > 0: argv.add @["--continuation-token", token]
    let page = dir / "page"
    let code = s.runPool(@[argv & s.endpointArgs()], @[page])[0]
    if code != 0:
      fail("aws s3api list-objects-v2 failed (exit " & $code & "): " & readFile(page & ".err").strip())
    var doc: JsonNode
    try: doc = parseJson(readFile(page))
    except CatchableError: fail("a page is not JSON")
    if doc.kind != JObject or doc{"truncated"} == nil or doc["truncated"].kind != JBool:
      fail("a page does not say whether it is the last")
    let keys = doc{"keys"}
    if keys != nil and keys.kind notin {JNull, JArray}: fail("a page's keys are not a list")
    if keys != nil and keys.kind == JArray:
      for k in keys:
        if k.kind != JString: fail("a key is not a string")
        result.add s.stripPrefix(k.getStr)
    if not doc["truncated"].getBool: return
    let next = doc{"next"}.getStr
    if next.len == 0 or next == token: fail("a page says that more follow and names no next one")
    token = next

method getMany*(s: S3ObjectStore, keys: seq[string]):
    Table[string, tuple[data: string, ok: bool]] =
  ## Each object into its own file, concurrently. A failed copy is `ok: false`,
  ## exactly what `get` reports for it.
  result = initTable[string, tuple[data: string, ok: bool]]()
  if keys.len == 0: return
  let dir = s.poolDir("get")
  defer: removeDir dir
  var argvs: seq[seq[string]]
  var outs: seq[string]
  for i, k in keys:
    argvs.add @["s3", "cp", "--only-show-errors",
                "s3://" & s.bucket & "/" & s.fullKey(k), dir / ($i & ".obj")] & s.endpointArgs()
    outs.add dir / ($i & ".log")
  let codes = s.runPool(argvs, outs)
  for i, k in keys:
    let f = dir / ($i & ".obj")
    result[k] = if codes[i] == 0 and fileExists(f): (readFile(f), true) else: ("", false)

proc transferEnv*(s: S3ObjectStore): StringTableRef =
  ## The environment for a bulk `aws s3 cp`: the caller's own, with
  ## `AWS_CONFIG_FILE` pointing at a copy of the caller's config that adds the
  ## CLI's S3 transfer settings to the active profile.
  ##
  ## `max_concurrent_requests` is the parallel upload: the CLI's default of 10
  ## requests in flight is what a 21,000-object rank otherwise crawls through.
  ## `multipart_threshold` is raised so an object below 64 MiB is one PUT, whose
  ## ETag is its MD5 — the property `--refresh` and the pre-flip confirmation
  ## compare against without reading the object back.
  ##
  ## A profile that ALREADY carries an `s3 =` block is left exactly as written: an
  ## operator's tuning wins, and a duplicate key is a parse error in the CLI.
  let profile = getEnv("AWS_PROFILE", getEnv("AWS_DEFAULT_PROFILE", "default"))
  let header = if profile == "default": "[default]" else: "[profile " & profile & "]"
  let src = getEnv("AWS_CONFIG_FILE", getHomeDir() / ".aws" / "config")
  var cfg = if fileExists(src): readFile(src) else: ""
  # The profile's own section, if present, from its header to the next one.
  let at = cfg.find(header)
  var section = ""
  if at >= 0:
    let nxt = cfg.find("\n[", at + header.len)
    section = if nxt < 0: cfg[at .. ^1] else: cfg[at ..< nxt]
  if section.contains("\ns3 ") or section.contains("\ns3="):
    return nil                    # inherit: the operator's settings, untouched
  let s3 = "s3 =\n  max_concurrent_requests = " & $s.transferConcurrency &
           "\n  multipart_threshold = 64MB\n  multipart_chunksize = 16MB\n"
  if at >= 0:
    let insertAt = at + section.len
    cfg = cfg[0 ..< insertAt].strip(leading = false) & "\n" & s3 & cfg[insertAt .. ^1]
  else:
    cfg = cfg & (if cfg.len > 0 and not cfg.endsWith("\n"): "\n" else: "") &
          header & "\n" & s3
  let path = getTempDir() / "bt-aws-config-" & $getpid()
  writeFile(path, cfg)
  result = newStringTable(modeCaseSensitive)
  for k, v in envPairs(): result[k] = v
  result["AWS_CONFIG_FILE"] = path

method putMany*(s: S3ObjectStore, items: seq[BulkItem]) =
  ## Stage hardlinks into a directory shaped like the key space, then one
  ## `aws s3 cp --recursive`.
  ##
  ## HARDLINKS, so staging N objects costs N directory entries and copies no
  ## bytes; a cross-device link (the tree and $TMPDIR on different filesystems)
  ## falls back to a copy rather than failing. The staged files are ordinary
  ## seekable files — the hazard `putIfAbsent` documents above cannot recur here.
  ##
  ## `cp --recursive`, NOT `s3 sync`. Sync would re-decide what to transfer using
  ## size and modification time, which is not the comparison the publisher just
  ## made: an object whose bytes changed without changing length, staged fresh
  ## with a new mtime, is a coin flip under sync's rules and a certainty under
  ## cp's. The publisher owns the decision; this method owns only the transfer.
  ##
  ## A NON-ZERO EXIT RAISES. `publishChain` flushes at every rank boundary and
  ## flips `current.json` only after the last flush returns, so a failed batch
  ## propagates out before the pointer can advertise content that is not there.
  ##
  ## ── AND IT IS ONE `cp` PER ENCODING, NOT ONE PER BATCH (CCP-6) ────────────
  ##
  ## `--content-encoding` is a property of the COMMAND, so a single recursive cp
  ## stamps every object it transfers with the same value. A batch holding both a
  ## pre-compressed container and an identity JSON document therefore cannot be one
  ## call: the only two ways to make it one are to stamp the JSON with an encoding
  ## it does not have, or to leave the container without the one it does, and both
  ## produce objects that every consumer fails on and none can diagnose.
  ##
  ## So the batch is PARTITIONED by encoding and each group gets its own cp. For
  ## every tree this repository publishes today that is exactly one group with no
  ## flag, i.e. byte-for-byte the call this method always made.
  if items.len == 0: return
  # ── CREATE-ONLY ITEMS GO UP ONE CONDITIONAL PUT EACH (SEC-962) ──────────────
  #
  # A recursive `cp` overwrites whatever is at the key, so an item that must not
  # replace an object that appeared after the publisher read the store back is sent
  # as `put-object --if-none-match '*'` from its own (seekable) file, with its own
  # headers. A 412 is that object having appeared; it is collected and raised once
  # the rest are written, and any other failure raises at once.
  var appeared: seq[string]
  for it in items:
    if not it.createOnly: continue
    var args = @["s3api", "put-object", "--bucket", s.bucket, "--key", s.fullKey(it.key),
                 "--if-none-match", "*", "--body", it.srcPath]
    if it.contentEncoding.len > 0: args.add ["--content-encoding", it.contentEncoding]
    args.add cacheControlArgs(it.key)
    let (outp, code) = s.run(args & s.endpointArgs())
    if code == 0: continue
    if isPreconditionFailure(outp):
      appeared.add it.key
      continue
    raise newException(CatchableError, "aws s3api put-object --if-none-match failed for " &
      it.key & " (exit " & $code & "): " & outp.strip())
  defer:
    if appeared.len > 0: raiseAppeared(appeared)
  # Grouped by BOTH headers, because each is a property of the whole `cp` command.
  var byEncoding = initOrderedTable[string, seq[BulkItem]]()
  for it in items:
    if it.createOnly: continue
    let g = it.contentEncoding & "\t" & cacheControlFor(it.key)
    if not byEncoding.hasKey(g):
      byEncoding[g] = @[]
    byEncoding[g].add it
  let dest = "s3://" & s.bucket & "/" &
    (if s.prefix.len > 0: s.prefix.strip(chars = {'/'}) & "/" else: "")
  for groupKey, group in byEncoding:
    let enc = group[0].contentEncoding
    let cc = cacheControlFor(group[0].key)
    let stage = getTempDir() / "bt-bulk-" & $getpid() & "-" & $epochTime().int64 & "-" &
                $(cast[uint](group[0].key.hash) mod 1_000_000'u)
    createDir stage
    defer: removeDir stage
    for it in group:
      let dst = stage / it.key
      createDir parentDir(dst)
      try:
        createHardlink(it.srcPath, dst)
      except CatchableError:
        copyFile(it.srcPath, dst)
    var args = @["s3", "cp", stage, dest, "--recursive", "--only-show-errors"]
    if enc.len > 0: args.add ["--content-encoding", enc]
    if cc.len > 0: args.add ["--cache-control", cc]
    let (outp, code) = s.run(args & s.endpointArgs(), env = s.transferEnv())
    if code != 0:
      raise newException(CatchableError,
        "aws s3 cp --recursive" & (if enc.len > 0: " --content-encoding " & enc else: "") &
        " failed for " & $group.len & " object(s) (exit " & $code & "): " & outp.strip())
