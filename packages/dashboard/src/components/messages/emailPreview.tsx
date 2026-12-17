import { forcePreviewLinksNewTab } from "../../lib/emailLinks";

export default function EmailPreview({ body }: { body: string }) {
  return (
    <iframe
      srcDoc={`<!DOCTYPE html>${forcePreviewLinksNewTab(body)}`}
      title="email-body-preview"
      style={{
        border: "none",
        height: "100%",
        width: "100%",
      }}
    />
  );
}
