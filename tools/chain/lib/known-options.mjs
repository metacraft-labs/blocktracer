// known-options.mjs — a command line that a tool does not fully understand is refused.
//
// Most tools here look for the options they know and never see the others, so a typo changes what
// a run does without a word: with `--no-publsih` in place of `--no-publish`, a range is published.
// A tool that writes, replays or publishes names its options here and refuses anything else before
// it does anything. How it then reads a value stays its own.

/**
 * What is wrong with a command line, or '' when every word of it is known.
 *
 * Refused: an option that is not listed, an option whose value is missing or is itself an option,
 * and a word that is neither an option nor a value (`-no-publish`, `no-publish`).
 *
 * The text names options only, never a value: a value can be the address of a node.
 *
 * @param {string[]} argv the arguments after the script name
 * @param {{values?: string[], switches?: string[], equals?: string[]}} known option names without
 *   the dashes: those with a value, those without, and those of `values` that a tool also reads as
 *   `--name=value`
 */
export function optionsProblem(argv, { values = [], switches = [], equals = [] }) {
  const takes = `It takes ${[...values.map((n) => `--${n} VALUE`), ...switches.map((n) => `--${n}`)].join(', ')}.`;
  for (let i = 0; i < argv.length; i++) {
    const word = argv[i];
    if (!word.startsWith('-')) {
      return `argument ${i + 1} is neither an option nor the value of one. ${takes}`;
    }
    const eq = word.indexOf('=');
    const shown = eq < 0 ? word : word.slice(0, eq);
    const name = shown.startsWith('--') ? shown.slice(2) : null;
    if (eq >= 0) {
      if (!equals.includes(name)) return `unknown option ${shown}=. ${takes}`;
    } else if (switches.includes(name)) {
      continue;
    } else if (values.includes(name)) {
      const value = argv[++i];
      if (value === undefined || value.startsWith('--')) return `${shown} needs a value. ${takes}`;
    } else {
      return `unknown option ${shown}. ${takes}`;
    }
  }
  return '';
}

/** The options `nodeDeclarationFromArgv` (node-trust.mjs) reads. */
export const NODE_OPTIONS = Object.freeze(['trusted-node', 'node-trust', 'node-label']);
