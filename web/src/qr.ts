/** Renders a QR code as an <svg> element (built with DOM APIs; no inline styles). */
import { encode } from "uqr";

const SVG_NS = "http://www.w3.org/2000/svg";

export function qrSvg(text: string): SVGSVGElement {
  const qr = encode(text, { ecc: "M", border: 2 });
  const n = qr.size;
  let d = "";
  for (let y = 0; y < n; y++) {
    const row = qr.data[y]!;
    for (let x = 0; x < n; x++) {
      // Merge horizontal runs of dark modules into one rect.
      if (!row[x]) continue;
      let run = 1;
      while (x + run < n && row[x + run]) run++;
      d += `M${x} ${y}h${run}v1h-${run}z`;
      x += run - 1;
    }
  }
  const svg = document.createElementNS(SVG_NS, "svg");
  svg.setAttribute("viewBox", `0 0 ${n} ${n}`);
  svg.setAttribute("shape-rendering", "crispEdges");
  svg.setAttribute("role", "img");
  const bg = document.createElementNS(SVG_NS, "rect");
  bg.setAttribute("width", String(n));
  bg.setAttribute("height", String(n));
  bg.setAttribute("fill", "#f4f2ee");
  const path = document.createElementNS(SVG_NS, "path");
  path.setAttribute("d", d);
  path.setAttribute("fill", "#0a0a0a");
  svg.append(bg, path);
  return svg;
}
