const urlField = document.querySelector('#mcp-url');
const copyButton = document.querySelector('#copy-mcp-url');
const status = document.querySelector('#copy-status');

if (urlField && copyButton && status && navigator.clipboard) {
  copyButton.hidden = false;
  copyButton.addEventListener('click', async () => {
    try {
      await navigator.clipboard.writeText(urlField.value);
      copyButton.textContent = 'Copied';
      status.textContent = 'MCP server URL copied.';
    } catch {
      urlField.focus();
      urlField.select();
      status.textContent = 'The URL is selected. Press Ctrl+C or Command+C to copy it.';
    }
  });
}
