// "New device login" warning email: built from user_sessions rows as the
// login's invalidateOtherSessions() returns them (snake_case, device_info JSONB).
const mockSendMail = jest.fn().mockResolvedValue({ messageId: 'test-message' });

jest.mock('nodemailer', () => ({
    createTransport: () => ({ sendMail: mockSendMail, verify: jest.fn() }),
}));

process.env.EMAIL_USER = 'sender@example.test';
process.env.EMAIL_PASS = 'not-a-real-password';
process.env.EMAIL_FROM = 'sender@example.test';

const { sendMultipleDeviceWarningEmail } = require('../src/config/email');

const currentDevice = { deviceType: 'desktop', browser: 'Chrome', os: 'Windows' };

beforeEach(() => {
    mockSendMail.mockClear();
    jest.spyOn(console, 'log').mockImplementation(() => {});
});

afterEach(() => jest.restoreAllMocks());

test('lists the ended sessions from their database rows', async () => {
    const result = await sendMultipleDeviceWarningEmail('buyer@example.test', 'Asha K', currentDevice, [
        {
            device_info: { deviceType: 'mobile', browser: 'Safari', os: 'iOS' },
            ip_address: '203.0.113.7',
            last_activity: '2026-12-28T06:00:00.000Z',
        },
    ]);

    expect(result.success).toBe(true);
    expect(mockSendMail).toHaveBeenCalledTimes(1);
    const { to, html } = mockSendMail.mock.calls[0][0];
    expect(to).toBe('buyer@example.test');
    expect(html).toContain('desktop - Chrome on Windows');
    expect(html).toContain('mobile - Safari on iOS');
    expect(html).toContain('IP: 203.0.113.7');
    expect(html).not.toContain('undefined');
});

test('a session saved without device details still sends', async () => {
    await sendMultipleDeviceWarningEmail('buyer@example.test', 'Asha K', currentDevice, [
        { device_info: null, ip_address: null, last_activity: null },
    ]);

    const { html } = mockSendMail.mock.calls[0][0];
    expect(html).toContain('Device - Unknown browser on Unknown OS');
    expect(html).toContain('IP: unknown | Last active: unknown');
    expect(html).not.toContain('undefined');
    expect(html).not.toContain('Invalid Date');
});

test('values from the request are escaped', async () => {
    await sendMultipleDeviceWarningEmail('buyer@example.test', '<b>Asha</b>', currentDevice, [
        {
            device_info: { deviceType: 'mobile', browser: '<script>x</script>', os: 'Android' },
            ip_address: '"><img src=x>',
            last_activity: '2026-12-28T06:00:00.000Z',
        },
    ]);

    const { html } = mockSendMail.mock.calls[0][0];
    expect(html).toContain('Hi &lt;b&gt;Asha&lt;/b&gt;');
    expect(html).toContain('&lt;script&gt;x&lt;/script&gt;');
    expect(html).toContain('IP: &quot;&gt;&lt;img src=x&gt;');
    expect(html).not.toContain('<script>');
    expect(html).not.toContain('<img');
});
