// Compiled Zenji program (zenji.so), gzip+base64 in 4 chunks with checksums.
import p0 from "./_p0.js"; import p1 from "./_p1.js"; import p2 from "./_p2.js"; import p3 from "./_p3.js";
import crypto from "crypto";
export const CHUNK_SHA = ["83b8f9d255f5ac1f","2e44288824136a70","11a20593ac3f49bc","ba0372c98d56036d"];
export const SO_SHA256 = "6fddda7d116a8949958cb17150629d8855be4fc35dfd8f1d5ee222d6834f0409";
export function check() { return [p0, p1, p2, p3].map((s, i) => crypto.createHash("sha256").update(s).digest("hex").slice(0, 16) === CHUNK_SHA[i]); }
export default [p0, p1, p2, p3].join("");
