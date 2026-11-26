#!/usr/bin/env node
// Gallery comments from the terminal:
//   node gallery-comments-cli.mjs list [--all]     newest last; --all includes hidden
//   node gallery-comments-cli.mjs hide <id>        take one down
//   node gallery-comments-cli.mjs show <id>        put one back (or release a held one)
import { GalleryComments } from './gallery-comments.js';
const gc = new GalleryComments();
const [cmd, arg] = process.argv.slice(2);
if (cmd === 'hide' || cmd === 'show') { console.log(gc[cmd](arg) ? `${cmd}: ${arg}` : `no comment ${arg}`); }
else for (const c of gc.read()) if (!c.hidden || arg === '--all') console.log(`${c.ts.slice(0, 16)}  ${c.id}${c.hidden ? ' [hidden]' : ''}  ${c.key}  from ${c.from}  ${c.name}: ${c.text.replace(/\n/g, ' ⏎ ')}`);
