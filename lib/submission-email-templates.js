import { UUID_PATTERN } from "./certificate-record.js";

const MUSEUM = "https://the-human-mosaic-immersive-app.vercel.app/";
const SITE = "https://thehumanmosaic.art";
export const REJECTION_REASONS = new Set([
  "The image does not comply with The Human Mosaic Community Guidelines.",
  "The image does not match the selected room or theme.",
  "The image quality is too low, blurry, or unsuitable for display.",
  "The image contains content that cannot be accepted for publication.",
]);

export function escapeHtml(s) {
  return String(s).replace(/[&<>"']/g,v=>({
    "&":"&amp;","<":"&lt;",">":"&gt;",'"':"&quot;","'":"&#39;",
  })[v]);
}

function clean(s,limit) {
  if(typeof s!=="string")throw new Error("Missing email text");
  const v=s.normalize("NFC").trim().replace(/\s+/gu," ");
  if(!v || [...v].length>limit || /[\p{Cc}]/u.test(v))throw new Error("Invalid email text");
  return v;
}

export function buildSubmissionEmail(record,kind,recipient,pdf=null,reason=null) {
  const id=record?.submission_id;
  if(typeof id!=="string"||!UUID_PATTERN.test(id))throw new Error("Invalid notification ID");
  const name=clean(record.full_name,300),room=clean(record.room,50),wall=clean(record.wall,50);
  const position=record.coordinates;
  if(!position || !["legacy","v2"].includes(position.layout))throw new Error("Invalid notification position");
  const fields=[
    ["Submission ID",id],["Room",room],["Wall",wall],["Section",String(position.section)],
    ...(position.layout==="legacy"?[["View",String(position.view)]]:[]),
    ["Position",String(position.position)],
  ];
  const detailsHtml=fields.map(([label,val])=>`<p><strong>${escapeHtml(label)}:</strong> ${escapeHtml(val)}</p>`).join("");
  const detailsText=fields.map(([label,val])=>`${label}: ${val}`).join("\n");
  const share=`${SITE}/share.html?id=${encodeURIComponent(id)}`;
  const verify=`${SITE}/verify.html?id=${encodeURIComponent(id)}`;
  const replacement=`${MUSEUM}?replacementSubmissionId=${encodeURIComponent(id)}`;
  const button=(url,label)=>`<p style="margin:22px 0"><a href="${escapeHtml(url)}" style="display:inline-block;background:#111;color:#fff;text-decoration:none;padding:14px 22px;border-radius:10px;font-weight:700">${escapeHtml(label)}</a></p>`;
  let title,subject,paragraphs,linksHtml="",linksText="",attachments;
  switch(kind) {
    case "submitted":
      title=subject="Your submission has been received";
      paragraphs=["Thank you for taking part in The Human Mosaic.","Your image has been successfully submitted and is now in the official review process.","Once approved, your memory will become part of the museum and you will receive your official certificate."];
      break;
    case "replacement_submitted":
      title=subject="Your replacement image has been received";
      paragraphs=["Your new image has been received and is ready for human review.","Your original position and Submission ID remain unchanged. No additional payment was required."];
      break;
    case "approved":
      title="Welcome to The Human Mosaic";
      subject="Welcome to The Human Mosaic — Your place is reserved";
      if(!Buffer.isBuffer(pdf)||!pdf.length||pdf.subarray(0,5).toString()!=="%PDF-")throw new Error("Missing certificate PDF");
      paragraphs=["Your image has been approved and is now part of this global artwork.","Your official certificate is attached to this email."];
      attachments=[{filename:`certificate-${id}.pdf`,content:pdf.toString("base64")}];
      linksHtml=button(verify,"Verify Your Certificate")+button(share,"Open My Share Card")+button(MUSEUM,"Visit The Human Mosaic Museum")+
        '<p>Follow us: <a href="https://www.facebook.com/profile.php?id=61573309801007">Facebook</a> · <a href="https://www.instagram.com/thehumanmosaic.art/">Instagram</a></p>';
      linksText=`Verify your certificate: ${verify}\nShare your contribution: ${share}\nVisit the museum: ${MUSEUM}\nFacebook: https://www.facebook.com/profile.php?id=61573309801007\nInstagram: https://www.instagram.com/thehumanmosaic.art/\n`;
      break;
    case "rejected":
      title=subject="Your submission requires a replacement";
      if(!REJECTION_REASONS.has(reason))throw new Error("Missing approved rejection reason");
      paragraphs=["Thank you for contributing to The Human Mosaic.","After careful human review, your image could not be approved for exhibition in its current form.",`Review note: ${reason}`,"Your original position has been preserved. You may upload a replacement image without making another payment."];
      linksHtml=button(replacement,"Upload Replacement Image");
      linksText=`Upload your replacement image: ${replacement}\n`;
      break;
    default: throw new Error("Invalid notification type");
  }
  const paragraphsHtml=paragraphs.map(p=>`<p>${escapeHtml(p)}</p>`).join("");
  const html=`<div style="font-family:Arial,Helvetica,sans-serif;line-height:1.6;color:#1f1f1f;max-width:680px;margin:0 auto;padding:24px"><div style="background:#fff;border:1px solid #e8e8e8;border-radius:20px;padding:32px"><p style="font-size:12px;letter-spacing:.14em;color:#777">ONE HUMANITY. MILLIONS OF FACES. ONE MOSAIC.</p><h2 style="margin:0 0 18px;font-size:28px">${escapeHtml(title)}</h2><p>Hello ${escapeHtml(name)},</p>${paragraphsHtml}<hr style="border:0;border-top:1px solid #e3e3e3;margin:24px 0">${detailsHtml}<hr style="border:0;border-top:1px solid #e3e3e3;margin:24px 0">${linksHtml}<p>For questions or support: <a href="mailto:info@thehumanmosaic.art">info@thehumanmosaic.art</a></p><p style="font-weight:700">— The Human Mosaic</p></div></div>`;
  const text=`${title}\n\nHello ${name},\n\n${paragraphs.join("\n\n")}\n\n${detailsText}\n\n${linksText}\nSupport: info@thehumanmosaic.art\n\n— The Human Mosaic`;
  return {from:"The Human Mosaic <info@mail.thehumanmosaic.art>",to:[recipient],subject,html,text,...(attachments?{attachments}:{})};
}
