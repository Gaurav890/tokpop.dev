import picomatch from 'picomatch';
import yaml from 'js-yaml';
import semver from 'semver';

export function parseData(text, format) {
  if (typeof text !== 'string' || Buffer.byteLength(text) > 4 * 1024 * 1024) throw new Error('SIZE_LIMIT');
  // Validate JSON grammar separately. The YAML reader also rejects duplicate mapping keys.
  const json = format === 'json' ? JSON.parse(text) : null;
  let nodes = 0;
  const value = yaml.load(text, {
    schema: yaml.JSON_SCHEMA,
    maxDepth: 80,
    json: false,
    listener(event, state) {
      if (event === 'open' && ++nodes > 160000) throw new Error('SIZE_LIMIT');
      if (state.anchor) throw new Error('UNSUPPORTED_REFERENCE');
    },
  });
  return format === 'json' ? json : value;
}
export const inRange = (version, range) => !!semver.valid(version) && semver.satisfies(version, range);
export const isRange = (range) => semver.validRange(range) !== null;

export const workspaceMatcher = (pattern) =>
  picomatch(pattern, { nonegate: true, strictBrackets: true, maxLength: 256 });
