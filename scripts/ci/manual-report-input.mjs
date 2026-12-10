// Validate before any credential-bearing step. No operator input in diagnostics.
import {execFileSync} from 'node:child_process';
const [kind, ...args] = process.argv.slice(2);
const integer = (s,max) => /^[1-9][0-9]{0,2}$/.test(s) && Number(s)<=max;
const valid = {
  preflight: () => args.length===1 && (!args[0] || (/^[A-Za-z0-9][A-Za-z0-9._/-]{0,199}$/.test(args[0]) && (()=>{try{execFileSync('git',['check-ref-format','refs/heads/'+args[0]],{stdio:'ignore'});return true}catch{return false}})())),
  perf: () => args.length===3 && (!args[0] || /^[a-f0-9]{7,40}$/.test(args[0])) && args.slice(1).every(v=>['true','false'].includes(v)),
  rum: () => args.length===1 && integer(args[0],720),
  errors: () => args.length===1 && integer(args[0],100),
};
if (!Object.hasOwn(valid,kind) || !valid[kind]()) {console.error('status=invalid_input');process.exit(2)}
