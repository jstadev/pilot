// A parent of one speech helper (src/speech/process.js). argv: helper file, then "exit" (exit when the helper answered)
// or "stay" (wait to be killed). It prints the helper's PID.
import { pathToFileURL } from 'node:url';
import { helper } from '../../src/speech/process.js';

const [file, mode] = process.argv.slice(2);
const child = helper(pathToFileURL(file));
console.log(child.pid);
if (mode === 'exit') child.call({}).then(() => process.exit(0));
else setInterval(() => {}, 1000);
