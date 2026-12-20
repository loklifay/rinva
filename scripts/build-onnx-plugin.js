import { buildDll } from './build-dll.js';

const dist = buildDll('onnx-plugin', ['rinva_onnx.dll', 'DirectML.dll']);

console.log(`\nDone: ${dist}`);
console.log('Put both libraries next to rinva.exe: the app looks for them only there.');
