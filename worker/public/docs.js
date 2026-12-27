for (const code of document.querySelectorAll('[data-origin]')) {
  code.textContent = (code.dataset.template || code.textContent).replaceAll('__ORIGIN__', location.origin);
}
for (const button of document.querySelectorAll('[data-copy]')) {
  const label = button.textContent;
  button.addEventListener('click', async () => {
    try {
      await navigator.clipboard.writeText(button.previousElementSibling.textContent.trim());
      button.textContent = 'Copied';
    } catch {
      button.textContent = 'Copy unavailable';
    }
    setTimeout(() => { button.textContent = label; }, 1600);
  });
}
