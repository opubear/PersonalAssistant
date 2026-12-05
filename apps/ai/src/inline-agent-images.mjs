import { readFile } from 'node:fs/promises';
import { parentPort, workerData } from 'node:worker_threads';

const { record, images } = workerData;
const inline = [];
for (const image of images) {
  const data = await readFile(image.path);
  inline.push({ type: 'image', data: data.toString('base64'), mimeType: image.mimeType });
}
if (record.type === 'prompt') record.images = inline;
else record.params.prompt.push(...inline);

const wire = new TextEncoder().encode(JSON.stringify(record) + '\n');
parentPort.postMessage(wire, [wire.buffer]);
