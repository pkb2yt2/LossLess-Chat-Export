// Verify the \( ... \) strip regex matches what's coming through table cells.
const samples = [
  String.raw`\(\bar{x}=\frac{1}{n}\sum_{i=1}^n x_i\)`,
  String.raw`\(\nabla f(x)\)`,
  String.raw`\(\begin{bmatrix}1&2\\3&4\end{bmatrix}\)`,
  String.raw`\[\sum_{i=1}^{n}i=\frac{n(n+1)}{2}\]`,
  // Negative case: should NOT match
  String.raw`x^2 + y^2 = z^2`,
];

for (const s of samples) {
  const parenMatch = s.match(/^\\\((.+)\\\)$/s);
  const brackMatch = s.match(/^\\\[(.+)\\\]$/s);
  if (parenMatch) console.log("PAREN:", JSON.stringify(parenMatch[1]).slice(0, 60));
  else if (brackMatch) console.log("BRACK:", JSON.stringify(brackMatch[1]).slice(0, 60));
  else console.log("MISS:", JSON.stringify(s).slice(0, 60));
}
