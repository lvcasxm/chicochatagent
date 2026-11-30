import { expect, test, type Locator } from '@playwright/test';
import { seriousViolations, signIn } from './support';

/** Um "print" PNG de 96×48: fundo azul com uma faixa escura. */
const SCREENSHOT = {
  name: 'erro.png',
  mimeType: 'image/png',
  buffer: Buffer.from(
    'iVBORw0KGgoAAAANSUhEUgAAAGAAAAAwCAIAAABhdOiYAAAAdElEQVR42u3aMRGAMAxAUcLVARZiqSproVIqATyggIklvXt/z9B3ydbIeR/67kQACBAgQIAAAQIkQIAAAapW+zP89NzlnddYNsiJAQIECBAgAQIECBAgQIAACRAgQIAA1S58wbNBgAABAgQIECABAgQIULVeuj4G+Yr1m3UAAAAASUVORK5CYII=',
    'base64',
  ),
};

/** A imagem carregou de verdade (o navegador decodificou o arquivo), e não só a tag. */
async function expectLoaded(image: Locator) {
  await expect(image).toBeVisible();
  await expect
    .poll(() => image.evaluate((el: HTMLImageElement) => el.complete && el.naturalWidth > 0))
    .toBe(true);
}

test.describe('anexo de imagem (IA e GLPI de mentira)', () => {
  test('anexa, envia, continua na conversa ao recarregar e chega à transcrição do chamado', async ({
    page,
    context,
    browser,
  }) => {
    await signIn(context, 'user');
    await page.goto('/');
    const composer = page.getByLabel('Mensagem para o ChicoChat+');
    const send = page.getByRole('button', { name: 'Enviar mensagem' });

    // O campo de arquivo fica escondido: o botão "Anexar imagem" o abre.
    const chooser = page.waitForEvent('filechooser');
    await page.getByRole('button', { name: 'Anexar imagem' }).click();
    await (await chooser).setFiles(SCREENSHOT);
    await expectLoaded(page.getByRole('img', { name: 'Imagem anexada', exact: true }));
    await expect(composer).toHaveAttribute('placeholder', 'Conte o que aparece na imagem');
    await expect(send).toBeDisabled(); // A imagem não dispensa o texto.
    expect(await seriousViolations(page)).toEqual([]);

    await composer.fill('Minha impressora mostra este erro');
    await send.click();
    await expect(page.getByText('Para começar: qual equipamento')).toBeVisible();
    await expect(page).toHaveURL(/\/c\/[0-9a-f-]{36}$/);
    await expect(page.getByRole('img', { name: 'Imagem anexada', exact: true })).toHaveCount(0);

    // Ao recarregar, a imagem vem do servidor, já reprocessada (WebP).
    await page.reload();
    const sent = page.getByRole('img', { name: 'Imagem anexada pela pessoa' });
    await expectLoaded(sent);
    const stored = await page.request.get((await sent.getAttribute('src')) ?? '');
    expect(stored.status()).toBe(200);
    expect(stored.headers()['content-type']).toBe('image/webp');

    // A conversa segue até o formulário e o chamado é aberto.
    await composer.fill('É a impressora da sala 3');
    await send.click();
    await expect(page.getByText('Reinicie')).toBeVisible();
    await composer.fill('O problema continua');
    await send.click();
    await expect(page.getByText('Abertura de chamado liberada')).toBeVisible();
    await page.evaluate(() => window.scrollTo(0, document.body.scrollHeight));
    await page.getByRole('button', { name: 'Abrir chamado' }).first().click();
    const dialog = page.getByRole('dialog');
    await dialog.getByLabel('Seu setor').fill('Secretaria de Saúde');
    await dialog.getByLabel('IP da máquina').fill('10.0.0.10');
    await dialog.getByRole('button', { name: 'Abrir chamado' }).click();
    await expect(dialog.getByText(/Chamado nº \d+/).first()).toBeVisible();

    // O link da transcrição vai no texto do chamado; o técnico abre e vê a imagem.
    const mine = await (await page.request.get('/api/tickets/mine')).text();
    const link = /\/conversa\/[A-Za-z0-9_-]{43}/.exec(mine)?.[0];
    expect(link).toBeTruthy();
    const tecnico = await browser.newContext({
      baseURL: test.info().project.use.baseURL,
      viewport: page.viewportSize(),
    });
    try {
      await signIn(tecnico, 'tecnico');
      const tecnicoPage = await tecnico.newPage();
      await tecnicoPage.goto(link ?? '');
      await expect(tecnicoPage.getByRole('heading', { name: /Chamado nº \d+/ })).toBeVisible();
      await expectLoaded(tecnicoPage.getByRole('img', { name: 'Imagem anexada pela pessoa' }));
    } finally {
      await tecnico.close();
    }
  });

  test('arquivo que não é imagem aceita é recusado no navegador, sem enviar nada', async ({
    page,
    context,
  }) => {
    await signIn(context, 'user');
    await page.goto('/');
    const chooser = page.waitForEvent('filechooser');
    await page.getByRole('button', { name: 'Anexar imagem' }).click();
    await (
      await chooser
    ).setFiles({
      name: 'documento.pdf',
      mimeType: 'application/pdf',
      buffer: Buffer.from('%PDF-1.4'),
    });
    await expect(page.getByRole('alert')).toContainText('Envie uma imagem PNG, JPEG ou WebP.');
    await expect(page.getByRole('img', { name: 'Imagem anexada', exact: true })).toHaveCount(0);
  });
});
