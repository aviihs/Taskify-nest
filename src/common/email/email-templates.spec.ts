import { env } from '../config/env.config';
import { invitationEmail, otpEmail } from './email-templates';

describe('email templates', () => {
  const invite = () =>
    invitationEmail({
      inviterName: 'Shiva',
      workspaceName: 'Acme',
      role: 'MEMBER',
      acceptUrl: `${env.appUrl}/invitations`,
    });

  it('links every email to the live web app', () => {
    const otp = otpEmail({
      firstName: 'Shiva',
      otp: '123456',
      expiresInMinutes: 10,
      purpose: 'verify-email',
    });
    for (const mail of [otp, invite()]) {
      expect(mail.html).toContain(`href="${env.appUrl}"`);
      expect(mail.html).toContain('Open Taskify');
      expect(mail.text).toContain(`Taskify: ${env.appUrl}`);
    }
  });

  it('sends invitations to the web app invitations page', () => {
    const mail = invite();
    expect(mail.html).toContain(`href="${env.appUrl}/invitations"`);
    expect(mail.html).not.toMatch(/[^:]\/\/invitations/);
  });

  it('defaults to the live site without a trailing slash', () => {
    if (process.env.APP_URL) return; // overridden in this environment
    expect(env.appUrl).toBe('https://web.taskify.bhusalshiva.com.np');
  });
});
