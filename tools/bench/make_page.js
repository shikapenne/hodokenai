// Builds bench.html: a single page that times the physics (and the drawing) on your own PC.
// usage: node make_page.js [necklaces = 10,20,40,80] > bench.html   (heaps come from pile.js, cached in the temp folder)
const fs = require('fs'), path = require('path');
const { heap } = require('./pile.js');
const NS = (process.argv[2] || '10,20,40,80').split(',').map(Number);
const strip = src => src.replace(/if \(typeof module !== 'undefined'\)[^\n]*\n/, '');
const oldSrc = strip(fs.readFileSync(path.join(__dirname, '../src/sim.js'), 'utf8'));
const fastSrc = strip(fs.readFileSync(path.join(__dirname, 'simfast.js'), 'utf8'));
const heaps = NS.map(n => {
  const h = heap(n), i16 = new Int16Array(h.pos.length);
  for (let i = 0; i < h.pos.length; i++) i16[i] = Math.round(h.pos[i] * 20);
  return { n, W: h.W, H: h.H, spec: h.spec, pos: Buffer.from(i16.buffer).toString('base64') };
});
// each sim lives in its own function scope so the two copies don't clash
const wrap = (name, src) => `const ${name} = (function () {\n${src}\nreturn Sim;\n})();`;
const tpl = fs.readFileSync(path.join(__dirname, 'page.html'), 'utf8');
process.stdout.write(tpl
  .replace('/*SIMS*/', () => wrap('SimOld', oldSrc) + '\n' + wrap('SimFast', fastSrc))
  .replace('/*HEAPS*/', () => 'const HEAPS = ' + JSON.stringify(heaps) + ';'));
