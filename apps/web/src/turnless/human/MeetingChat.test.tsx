import { renderToStaticMarkup } from "react-dom/server";
import { expect, it, vi } from "vite-plus/test";
import { MeetingBody } from "./MeetingBody";

vi.mock("../../components/ui/button", () => ({ Button: () => null }));

it("renders meeting text as text and makes only HTTP links clickable", () => {
  const html = renderToStaticMarkup(
    <MeetingBody
      body={"Read https://example.com/a and <script>alert(1)</script> javascript:alert(2)"}
    />,
  );
  expect(html).toContain('href="https://example.com/a"');
  expect(html).toContain('rel="noopener noreferrer"');
  expect(html).toContain("&lt;script&gt;");
  expect(html).not.toContain('href="javascript:');
});
