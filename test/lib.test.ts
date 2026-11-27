import { parseCsv } from '../src/lib/csv';
import { leadSchema, scoreLead } from '../src/lib/lead';

describe('parseCsv', () => {
  it('handles quotes, escaped quotes, newlines in fields, CRLF and a BOM', () => {
    const text = '﻿email,name,company\r\na@x.com,"Souza, Ana","Acme ""BR""\nLtda"\r\n\r\n';
    expect(parseCsv(text)).toEqual([{ email: 'a@x.com', name: 'Souza, Ana', company: 'Acme "BR"\nLtda' }]);
  });

  it('detects the semicolon delimiter used by Excel in pt-BR', () => {
    expect(parseCsv('email;name;employees\nb@y.com;Bruno;1,5')).toEqual([
      { email: 'b@y.com', name: 'Bruno', employees: '1,5' },
    ]);
  });

  it('normalises header case and fills missing cells', () => {
    expect(parseCsv('Email,Name\nc@z.com')).toEqual([{ email: 'c@z.com', name: '' }]);
  });
});

describe('leadSchema', () => {
  it('normalises and applies defaults', () => {
    expect(leadSchema.parse({ email: ' Ana@ACME.com ', name: 'Ana', company: 'Acme', employees: '250', country: 'mx' })).toEqual({
      email: 'ana@acme.com',
      name: 'Ana',
      company: 'Acme',
      title: '',
      employees: 250,
      country: 'MX',
    });
  });

  it('rejects bad emails', () => {
    expect(leadSchema.safeParse({ email: 'not-an-email', name: 'x', company: 'y' }).success).toBe(false);
  });
});

describe('scoreLead', () => {
  const base = { email: 'ana@acme.com', name: 'Ana', company: 'Acme', title: '', employees: 0, country: 'US' };

  it('scores a senior buyer at a large LATAM company as hot, and explains why', () => {
    const r = scoreLead({ ...base, title: 'CTO', employees: 500, country: 'BR' });
    expect(r).toEqual({ score: 100, tier: 'hot', reasons: ['corporate email', 'decision maker', '200+ employees', 'target market'] });
  });

  it('scores a free-mail contact with no title as cold', () => {
    expect(scoreLead({ ...base, email: 'ana@gmail.com' }).tier).toBe('cold');
  });

  it('recognises Portuguese titles', () => {
    expect(scoreLead({ ...base, title: 'Gerente de Vendas' }).reasons).toContain('manager');
    expect(scoreLead({ ...base, title: 'Sócio-fundador' }).reasons).toContain('decision maker');
  });
});
