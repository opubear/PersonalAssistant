import { writeFile, rename, chmod, mkdir } from 'node:fs/promises';
import { dirname, relative, resolve } from 'node:path';
import { parseArgs } from 'node:util';
import { randomUUID } from 'node:crypto';

const { values } = parseArgs({
  options: {
    output: { type: 'string' },
    entry: { type: 'string' },
    'native-backend': { type: 'string' },
    'platform-helper': { type: 'string' },
  },
});
if (!values.output || !values.entry) throw new Error('需要 --output 和 --entry');
const output = resolve(values.output),
  root = dirname(output);
const quote = (value) => "'" + value.replaceAll("'", "'\\''") + "'";
const localPath = (value) => '"$capture_dir"/' + quote(relative(root, resolve(value)));
let command = 'exec "${QIYI_NODE_EXECUTABLE:-node}" ' + localPath(values.entry);
for (const key of ['native-backend', 'platform-helper'])
  if (values[key]) command += ` --${key} ${localPath(values[key])}`;
const script =
  '#!/bin/sh\nset -eu\ncapture_dir="$(CDPATH= cd -- "$(dirname -- "$0")" && pwd)"\n' +
  command +
  ' "$@"\n';
await mkdir(root, { recursive: true });
const temporary = output + '.' + randomUUID() + '.tmp';
await writeFile(temporary, script, { flag: 'wx', mode: 0o755 });
await chmod(temporary, 0o755);
await rename(temporary, output);
