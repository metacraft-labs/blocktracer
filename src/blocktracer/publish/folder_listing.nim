## Listing a folder: every entry, or an exception.
##
## A decision that rests on "nothing is there" needs a listing that reached its end. These
## raise `OSError` when one does not, and give a link by its own name.

import std/os
when defined(posix):
  from std/posix import nil

type EntryKind* = enum
  ekFile      ## a regular file
  ekFolder    ## a folder
  ekOther     ## a link (never followed), a socket, a device, ...

proc entriesOf*(dir: string): seq[string] =
  ## The names in `dir`. Raises `OSError` when the listing fails, at its start or in the
  ## middle.
  when defined(posix):
    let d = posix.opendir(dir)
    if d == nil: raiseOSError(osLastError(), dir)
    defer: discard posix.closedir(d)
    while true:
      posix.errno = 0
      let entry = posix.readdir(d)
      if entry == nil:
        if posix.errno != 0: raiseOSError(OSErrorCode(posix.errno), dir)
        break
      let name = $cast[cstring](addr entry.d_name)
      if name != "." and name != "..": result.add name
  else:
    for _, name in walkDir(dir, relative = true, checkDir = true): result.add name

proc entryKind*(path: string): EntryKind =
  ## What is at `path` itself; a link is `ekOther`, whatever it leads to. Raises `OSError`
  ## when that cannot be told, also when nothing is there.
  when defined(posix):
    var s: posix.Stat
    if posix.lstat(path.cstring, s) != 0: raiseOSError(osLastError(), path)
    if posix.S_ISREG(s.st_mode): ekFile
    elif posix.S_ISDIR(s.st_mode): ekFolder
    else: ekOther
  else:
    case getFileInfo(path, followSymlink = false).kind
    of pcFile: ekFile
    of pcDir: ekFolder
    else: ekOther

proc isAbsent*(path: string): bool =
  ## Whether NOTHING is at `path`, not even a link. False for every other answer, so a
  ## path below a folder that cannot be searched is not absent.
  when defined(posix):
    var s: posix.Stat
    if posix.lstat(path.cstring, s) == 0: return false
    posix.errno == posix.ENOENT
  else:
    not (fileExists(path) or dirExists(path) or symlinkExists(path))

proc everythingBelow*(dir: string): seq[tuple[path: string, kind: EntryKind]] =
  ## Every entry below `dir` that is not a folder, with its path relative to `dir`. Raises
  ## `OSError` when any folder on the way cannot be listed. An entry removed while this
  ## runs is left out.
  var todo = @[""]
  while todo.len > 0:
    let at = todo.pop()
    var names: seq[string]
    try: names = entriesOf(dir / at)
    except OSError:
      if at.len > 0 and isAbsent(dir / at): continue
      raise
    for name in names:
      let path = (if at.len > 0: at & "/" & name else: name)
      var kind: EntryKind
      try: kind = entryKind(dir / path)
      except OSError:
        if isAbsent(dir / path): continue
        raise
      if kind == ekFolder: todo.add path
      else: result.add (path, kind)

iterator filesBelow*(dir: string, unlisted: var seq[string]): string =
  ## Every entry below `dir` that is neither a folder nor a link, by its path relative to it,
  ## one after the other: the regular files, and a pipe, a socket or a device as well. A link
  ## is left out and not followed. A folder that cannot be listed whole, or whose entries
  ## cannot be told apart, is added to `unlisted` by the same kind of path ("" is `dir`
  ## itself), and the walk goes on beside it. An entry removed while this runs is left out.
  var todo = @[""]
  while todo.len > 0:
    let at = todo.pop()
    var names: seq[string]
    try: names = entriesOf(dir / at)
    except OSError:
      if at.len == 0 or not isAbsent(dir / at): unlisted.add at
    for name in names:
      let path = (if at.len > 0: at & "/" & name else: name)
      var kind = ekOther
      var known = true
      try: kind = entryKind(dir / path)
      except OSError: known = false
      if not known:
        if isAbsent(dir / path): continue
        unlisted.add at
        break
      if kind == ekFolder: todo.add path
      elif kind == ekFile or not symlinkExists(dir / path): yield path
