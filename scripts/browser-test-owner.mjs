export const browserTestOwner = {
  SHINIAN_OWNER_USERNAME: process.env.SHINIAN_OWNER_USERNAME || 'workspace-regression',
  SHINIAN_OWNER_PASSWORD: process.env.SHINIAN_OWNER_PASSWORD || 'regression-fixture-password',
};

export async function fillWorkspaceLogin(page, previewName) {
  const name = '.login-card input[type="text"]';
  const password = '.login-card input[type="password"]';
  const needsPassword = Boolean(await page.$(password));
  await page.click(name, { clickCount: 3 });
  await page.keyboard.press('Backspace');
  await page.type(name, needsPassword ? browserTestOwner.SHINIAN_OWNER_USERNAME : previewName);
  if (needsPassword) await page.type(password, browserTestOwner.SHINIAN_OWNER_PASSWORD);
}
