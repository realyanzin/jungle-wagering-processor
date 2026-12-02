import { describe, expect, it } from 'bun:test';
import {
    CurrencyMismatchError,
    InvalidMoneyError,
    Money,
} from '../../src/domain/value-objects/money';

describe('Money', () => {
    it('soma 0.10 + 0.20 sem erro de ponto flutuante e preserva imutbilidade', () => {
        const a = Money.from({ amount: '0.10', currency: 'BRL' });
        const b = Money.from({ amount: '0.20', currency: 'BRL' });

        const total = a.add(b);

        expect(total.toJSON()).toEqual({ amount: '0.30', currency: 'BRL' });
        expect(a.toJSON()).toEqual({ amount: '0.10', currency: 'BRL' }); // imutável!
    });


    it('subtrai, nega e compara corretamente (zero não é positivo)', () => {
        const cem = Money.from({ amount: '100', currency: 'BRL' });
        const oitenta = Money.from({ amount: '80.00', currency: 'BRL' });
        const zero = Money.zero('BRL');

        expect(cem.subtract(oitenta).toJSON()).toEqual({ amount: '20.00', currency: 'BRL' });
        expect(oitenta.negate().isNegative()).toBe(true);
        expect(oitenta.isLessThan(cem)).toBe(true);
        expect(zero.isZero()).toBe(true);
        expect(zero.isPositive()).toBe(false);
        expect(cem.isPositive()).toBe(true);
        expect(cem.toString()).toBe('100.00 BRL');
    });

    it('rejeita entradas inválidas (NaN, Infinity, 1e5, >2 casas, negativo, vazio, moeda inválida)', () => {
        const invalidAmounts = ['', ' ', 'NaN', 'Infinity', '1e5', '10.123', '-5.00', '25,00'];
        for (const amount of invalidAmounts) {
            expect(() => Money.from({ amount, currency: 'BRL' })).toThrow(InvalidMoneyError);
        }

        expect(() => Money.from({ amount: '10.00', currency: 'brl' })).toThrow(InvalidMoneyError);
        expect(() => Money.from({ amount: '10.00', currency: 'BR' })).toThrow(InvalidMoneyError);
    });

    it('dispara CurrencyMismatchError ao operar moedas diferentes', () => {
        const brl = Money.from({ amount: '10.00', currency: 'BRL' });
        const usd = Money.from({ amount: '10.00', currency: 'USD' });

        expect(() => brl.add(usd)).toThrow(CurrencyMismatchError);
        expect(() => brl.subtract(usd)).toThrow(CurrencyMismatchError);
        expect(() => brl.isLessThan(usd)).toThrow(CurrencyMismatchError);
        expect(() => brl.equals(usd)).toThrow(CurrencyMismatchError);
    });
});