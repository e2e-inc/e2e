import { connect } from 'node:net';
import { once } from 'node:events';
import { createInterface } from 'node:readline';

export type Mail = {
  host: string;
  port: number;
  from: string;
  to: string[];
  bcc?: string[];
  subject: string;
  text?: string;
  html?: string;
  related?: { html: string; cid: string; png: string };
};

export async function sendMail(mail: Mail): Promise<void> {
  const socket = connect({ host: mail.host, port: mail.port });

  await once(socket, 'connect');

  const lines = createInterface({ input: socket, crlfDelay: Infinity })[Symbol.asyncIterator]();

  const expectReply = async (code: string): Promise<void> => {
    while (true) {
      const { value, done } = await lines.next();

      if (done === true) {
        throw new Error(`the SMTP server closed the connection while ${code} was expected`);
      }

      if (/^\d{3} /.test(value) || /^\d{3}$/.test(value)) {
        if (!value.startsWith(code)) {
          throw new Error(`expected SMTP ${code}, got: ${value}`);
        }

        return;
      }
    }
  };

  const command = async (line: string, code: string): Promise<void> => {
    socket.write(`${line}\r\n`);

    await expectReply(code);
  };

  await expectReply('220');
  await command('EHLO localhost', '250');
  const sender = /<([^>]+)>/.exec(mail.from)?.[1] ?? mail.from;

  await command(`MAIL FROM:<${sender}>`, '250');

  for (const recipient of [...mail.to, ...(mail.bcc ?? [])]) {
    await command(`RCPT TO:<${recipient}>`, '250');
  }

  await command('DATA', '354');

  const body = message(mail)
    .split('\n')
    .map((line) => (line.startsWith('.') ? `.${line}` : line))
    .join('\r\n');

  await command(`${body}\r\n.`, '250');
  await command('QUIT', '221');

  socket.end();
}

function message(mail: Mail): string {
  const headers = [`From: ${mail.from}`, `To: ${mail.to.join(', ')}`, `Subject: ${mail.subject}`, 'MIME-Version: 1.0'];

  if (mail.related !== undefined) {
    return [
      ...headers,
      'Content-Type: multipart/related; boundary="e2e-maildev-related"',
      '',
      '--e2e-maildev-related',
      'Content-Type: text/html; charset=utf-8',
      '',
      mail.related.html,
      '--e2e-maildev-related',
      'Content-Type: image/png',
      'Content-Transfer-Encoding: base64',
      `Content-ID: <${mail.related.cid}>`,
      'Content-Disposition: inline; filename="image.png"',
      '',
      mail.related.png,
      '--e2e-maildev-related--',
    ].join('\n');
  }

  if (mail.html === undefined) {
    return [...headers, 'Content-Type: text/plain; charset=utf-8', '', mail.text ?? ''].join('\n');
  }

  if (mail.text === undefined) {
    return [...headers, 'Content-Type: text/html; charset=utf-8', '', mail.html].join('\n');
  }

  const boundary = 'e2e-maildev-boundary';

  return [
    ...headers,
    `Content-Type: multipart/alternative; boundary="${boundary}"`,
    '',
    `--${boundary}`,
    'Content-Type: text/plain; charset=utf-8',
    '',
    mail.text,
    `--${boundary}`,
    'Content-Type: text/html; charset=utf-8',
    '',
    mail.html,
    `--${boundary}--`,
  ].join('\n');
}
