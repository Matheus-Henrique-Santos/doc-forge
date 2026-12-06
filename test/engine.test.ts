import { describe, expect, it } from 'vitest';
import { renderTemplate, validateTemplate } from '../src/templates/engine.js';

const nbsp = (s: string) => s.replace(/ /g, ' ');

describe('motor de templates', () => {
  it('escapa os dados por padrão', () => {
    expect(renderTemplate('<p>{{nome}}</p>', '', { nome: '<script>alert(1)</script>' })).toBe(
      '<p>&lt;script&gt;alert(1)&lt;/script&gt;</p>',
    );
  });

  it('money em centavos no formato brasileiro', () => {
    expect(nbsp(renderTemplate('{{money total}}|{{money um}}|{{money zero}}', '', { total: 123456, um: 1, zero: 0 }))).toBe(
      'R$ 1.234,56|R$ 0,01|R$ 0,00',
    );
    expect(() => renderTemplate('{{money total}}', '', { total: 12.5 })).toThrow(/centavos/);
  });

  it('date no fuso de São Paulo, independente do fuso do processo', () => {
    // 02:30 UTC do dia 7 ainda é dia 6 em São Paulo.
    expect(renderTemplate('{{date quando}}', '', { quando: '2026-12-07T02:30:00Z' })).toBe('06/12/2026');
    expect(renderTemplate('{{date quando "datetime"}}', '', { quando: '2026-12-07T02:30:00Z' })).toBe('06/12/2026, 23:30');
    expect(() => renderTemplate('{{date quando}}', '', { quando: 'ontem' })).toThrow(/ISO 8601/);
  });

  it('modo estrito: variável ausente vira missing_variable', () => {
    expect(() => renderTemplate('<p>{{cliente.nome}}</p>', '', { cliente: {} })).toThrow(
      expect.objectContaining({ status: 422, code: 'missing_variable', extra: { variable: 'nome' } }),
    );
  });

  it('não expõe protótipos nem partials', () => {
    expect(renderTemplate('{{#with this}}{{upper nome}}{{/with}}', '', { nome: 'ana' })).toBe('ANA');
    expect(() => renderTemplate('{{constructor.name}}', '', {})).toThrow();
    expect(() => renderTemplate('{{> cabecalho}}', '', {})).toThrow(expect.objectContaining({ code: 'invalid_template' }));
  });

  it('valida sintaxe antes de gravar', () => {
    expect(() => validateTemplate('<p>{{#each itens}}{{nome}}</p>')).toThrow(expect.objectContaining({ code: 'invalid_template' }));
    expect(() => validateTemplate('<p>{{nome}}</p>')).not.toThrow();
  });

  it('junta o CSS ao documento', () => {
    expect(renderTemplate('<p>x</p>', 'p { color: red }', {})).toBe('<style>p { color: red }</style>\n<p>x</p>');
  });
});
