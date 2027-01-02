import { PDFDocument, rgb, StandardFonts } from "pdf-lib";
import QRCode from "qrcode";
import { readFile } from "node:fs/promises";
import crypto from "node:crypto";
import { UUID_PATTERN, positionFromRecord } from "./certificate-record.js";

const TEMPLATE_URL = "https://www.thehumanmosaic.art/certificate-base3.png";
const TEMPLATE_SHA256 = "41c5211b2c76aa910fb2e3c1211ecbe92c58aa2557b294944d2343d21defe9dd";
const TEMPLATE_MAX_BYTES = 5 * 1024 * 1024;

function checkedTemplate(bytes) {
  const b = Buffer.from(bytes);
  if (!b.length || b.length > TEMPLATE_MAX_BYTES
      || b.subarray(0,8).toString("hex") !== "89504e470d0a1a0a"
      || crypto.createHash("sha256").update(b).digest("hex") !== TEMPLATE_SHA256) {
    throw new Error("Certificate template integrity check failed");
  }
  return b;
}

async function loadTemplate() {
  // Prefer bundled bytes. If the deployment does not bundle static assets,
  // use the fixed first-party URL, never a request-controlled Host header.
  try {
    return checkedTemplate(await readFile(new URL("../certificate-base3.png", import.meta.url)));
  } catch (error) {
    if (error?.code !== "ENOENT") throw error;
  }
  const response = await fetch(TEMPLATE_URL, {
    redirect: "error", cache: "no-store", signal: AbortSignal.timeout(10000),
  });
  const type = (response.headers.get("content-type") || "").split(";")[0].trim().toLowerCase();
  const length = response.headers.get("content-length");
  if (!response.ok || response.redirected || type !== "image/png" || !response.body
      || (length !== null && (!/^\d+$/.test(length) || Number(length) > TEMPLATE_MAX_BYTES))) {
    throw new Error("Certificate template unavailable");
  }
  const reader = response.body.getReader();
  let total = 0;
  const chunks = [];
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      total += value.byteLength;
      if (total > TEMPLATE_MAX_BYTES) {
        await reader.cancel();
        throw new Error("Certificate template too large");
      }
      chunks.push(Buffer.from(value));
    }
  } finally {
    reader.releaseLock();
  }
  return checkedTemplate(Buffer.concat(chunks));
}

function printable(value, maximum, optional = false) {
  if (value === null && optional) return "";
  if (typeof value !== "string") throw new Error("Invalid certificate text");
  const clean = value.normalize("NFC").trim().replace(/\s+/gu, " ");
  if ((!optional && !clean) || [...clean].length > maximum || /[\p{Cc}]/u.test(clean)) {
    throw new Error("Invalid certificate text");
  }
  return clean;
}

function fit(font, value, maxWidth, start, minimum) {
  // Standard Helvetica has a limited character set. Reject unsupported
  // characters rather than silently changing the participant's name.
  for (let size = start; size >= minimum; size -= 0.5) {
    if (font.widthOfTextAtSize(value, size) <= maxWidth) return size;
  }
  throw new Error("Certificate text cannot fit");
}

function layoutName(font, name) {
  try {
    return [{ text: name, y: 360, size: fit(font, name, 610, 52, 24) }];
  } catch (error) {
    const words = name.split(" ");
    if (words.length < 2) throw error;
    let best = null;
    for (let i=1;i<words.length;i++) {
      const first=words.slice(0,i).join(" ");
      const second=words.slice(i).join(" ");
      try {
        const size=Math.min(fit(font,first,610,32,14),fit(font,second,610,32,14));
        if (!best || size>best[0].size) best=[
          {text:first,y:371,size},{text:second,y:339,size}
        ];
      } catch { /* try another word break */ }
    }
    if (!best) throw error;
    return best;
  }
}

export function certificateVerifyUrl(id) {
  if (typeof id !== "string" || !UUID_PATTERN.test(id)) throw new Error("Invalid certificate ID");
  return `https://thehumanmosaic.art/verify.html?id=${encodeURIComponent(id)}`;
}

export async function renderCertificatePdf(record, { templateBytes } = {}) {
  if (!record || record.approval_status !== "approved"
      || !Number.isInteger(record.review_version) || record.review_version < 0
      || !UUID_PATTERN.test(record.submission_id || "")) {
    throw new Error("Certificate is not eligible");
  }
  const location = positionFromRecord(record);
  const name = printable(record.full_name, 300).toUpperCase();
  const country = printable(record.country,150,true).toUpperCase();
  const qrUrl = certificateVerifyUrl(record.submission_id);
  const room = record.room.toUpperCase();
  const wall = record.wall.toUpperCase();

  const pdfDoc = await PDFDocument.create();
  const page = pdfDoc.addPage([842,595]);
  const image = await pdfDoc.embedPng(templateBytes === undefined
    ? await loadTemplate() : checkedTemplate(templateBytes));
  page.drawImage(image,{x:0,y:0,width:842,height:595});
  const regular = await pdfDoc.embedFont(StandardFonts.Helvetica);
  const bold = await pdfDoc.embedFont(StandardFonts.HelveticaBold);
  const gold = rgb(0.58,0.42,0.08);
  const dark = rgb(0.12,0.12,0.12);
  const soft = rgb(0.28,0.28,0.28);
  function centered(text,y,size,font,color) {
    const width=font.widthOfTextAtSize(text,size);
    page.drawText(text,{x:(842-width)/2,y,size,font,color});
  }
  for (const line of layoutName(bold,name)) centered(line.text,line.y,line.size,bold,gold);
  centered(`Official Participant • ${room} Room`,316,15,bold,dark);
  // No invented country; missing historical country is explicitly unknown.
  const countryLabel = country ? `FROM ${country}` : "COUNTRY NOT RECORDED";
  centered(countryLabel,248,fit(bold,countryLabel,630,17,8),bold,dark);

  page.drawText(`${room} ROOM`,{x:312,y:224,size:10.5,font:bold,color:dark});
  page.drawText(wall,{x:465,y:224,size:10.5,font:bold,color:dark});
  // Align each metadata group with the text beside the template icons,
  // rather than drawing over the section/crosshair glyphs.
  const sectionLabel = location.layout === "legacy"
    ? `SECTION ${location.section} • VIEW ${location.view}`
    : `SECTION ${location.section}`;
  const positionLabel = `POSITION ${location.position}`;
  page.drawText(sectionLabel,{x:312,y:205,size:fit(bold,sectionLabel,102,10.5,7.5),font:bold,color:dark});
  page.drawText(positionLabel,{x:465,y:205,size:fit(bold,positionLabel,100,10.5,7.5),font:bold,color:dark});
  centered(`CERTIFICATE ID: ${record.submission_id.toUpperCase()}`,190,8.5,regular,soft);
  const qr = await QRCode.toBuffer(qrUrl,{
    type:"png",margin:4,width:320,color:{dark:"#1f1f1f",light:"#FFFFFF"},
  });
  const qrImage=await pdfDoc.embedPng(qr);
  page.drawImage(qrImage,{x:700,y:468,width:78,height:78});
  const label="SCAN TO VERIFY";
  page.drawText(label,{x:700+(78-bold.widthOfTextAtSize(label,8))/2,y:455,size:8,font:bold,color:soft});
  return Buffer.from(await pdfDoc.save());
}
