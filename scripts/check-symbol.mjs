import { Encodings } from "@pdf-lib/standard-fonts";
const sym = Encodings.Symbol;
const test = ["α","β","γ","δ","θ","π","σ","Σ","Ω","∫","∑","√","∞","≤","≥","≠","±","≈","→","∂","∇","ℏ","p","a","-","ò","+","=","b","c","d","e","f","x","y","z","0","1","2","3","9","("," ",")"];
for (const ch of test) {
  const cp = ch.codePointAt(0);
  const ok = sym.canEncodeUnicodeCodePoint(cp);
  console.log(`${ch} (U+${cp.toString(16).padStart(4,'0')}): ${ok}`);
}
