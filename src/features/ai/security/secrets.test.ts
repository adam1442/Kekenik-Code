import { describe, expect, it } from 'vitest';
import { isSecretPath, parseAiIgnore, redact } from './secrets';

describe('secret files', () => {
  it('blocks credential files only', () => {
    for (const p of ['.env', 'a/.env.local', 'prod.env', 'x\\cert.PFX', 'key.pem', 'app.snk', 'secrets.json', 'data/secrets/kilo.key', 'C:\\Users\\a\\.ssh\\config'])
      expect(isSecretPath(p), p).toBe(true);
    for (const p of ['Env.cs', 'Keys.cs', 'appsettings.json', 'Secrets.cs', 'environment.ts']) expect(isSecretPath(p), p).toBe(false);
  });
  it('applies .aiignore like gitignore', () => {
    const ignored = parseAiIgnore('# c\n*.secret.cs\nprivate/\n/Only.cs\ndocs/**/draft?.md\n!keep.secret.cs\nپوشه من/\n');
    expect(['a/x.secret.cs', 'private/a.cs', 'src/private/a.cs', 'Only.cs', 'docs/a/b/draft1.md', 'پوشه من/a.cs', 'Private\\A.cs'].every(ignored)).toBe(true);
    expect(['keep.secret.cs', 'src/Only.cs', 'private.cs', 'docs/draft.md'].some(ignored)).toBe(false);
  });
});

describe('redact', () => {
  const leaks = (input: string, secret: string) => {
    const r = redact(input);
    expect(r.text, input).not.toContain(secret);
    expect(r.count).toBeGreaterThan(0);
  };
  it('removes tokens, keys and connection strings', () => {
    leaks(`var t = "ghp_${'a1'.repeat(18)}";`, 'a1a1a1');
    leaks(`// sk-${'Ab9'.repeat(12)}`, 'Ab9Ab9');
    leaks('"Default": "Server=db;Database=x;User Id=sa;Password=Hunter2!x;"', 'Hunter2');
    leaks('<add name="Db" connectionString="Data Source=.;Initial Catalog=a;Password=pw123456" />', 'pw123456');
    leaks('Server=.;Pwd=abc123;Trusted=no', 'abc123');
    leaks('{ "ApiKey": "q1w2e3r4t5", "x": 1 }', 'q1w2e3');
    leaks('private const string Password = "p@ssw0rd";', 'p@ssw0rd');
    leaks('<add key="ClearTextPassword" value="zzz999" />', 'zzz999');
    leaks('MY_API_KEY=abcdef123456', 'abcdef123456');
    leaks('https://user:topsecret@host/x', 'topsecret');
    leaks('Authorization: Bearer abcdefghijklmnop1234', 'abcdefghij');
    leaks('-----BEGIN RSA PRIVATE KEY-----\nMIIEabc\n-----END RSA PRIVATE KEY-----', 'MIIEabc');
  });
  it('leaves ordinary code alone', () => {
    for (const code of [
      'var password = PasswordBox.Password;', 'Password="{Binding Password}"', 'PasswordChar="*"', 'x:Name="Password"',
      'public string Token { get; set; }', 'var token = cancellationTokenSource.Token;', 'const string ApiKey = "";', 'Server = new Server();',
    ]) expect(redact(code)).toEqual({ text: code, count: 0 });
  });
});
