/** The typed message as safe HTML: text is escaped, blank lines make paragraphs, single line breaks stay, web addresses become links. */
const esc = (v: string) => v.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
export function textToHtml(text: string): string {
  return text
    .replace(/\r\n/g, '\n')
    .trim()
    .split(/\n{2,}/)
    .map((para) => {
      const safe = esc(para).replace(/(https?:\/\/[^\s<]+[^\s<.,;:!?)])/g, (u) => `<a href="${u}">${u}</a>`);
      return `<p style="margin:0 0 12px">${safe.replace(/\n/g, '<br>')}</p>`;
    })
    .join('');
}
