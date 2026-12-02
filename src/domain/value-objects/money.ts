import Decimal from "decimal.js";

export class InvalidMoneyError extends Error { }
export class CurrencyMismatchError extends Error { }

export interface MoneyProps {
    amount: string;   // decimal string, ex.: "25.00"
    currency: string; // ISO-4217
}

const CURRENCY_REGEX = /^[A-Z]{3}$/;
const AMOUNT_REGEX = /^\d+(\.\d{1,2})?$/;

export class Money {
    private constructor(
        private readonly value: Decimal,
        public readonly currency: string,
    ) { }

    static from(props: MoneyProps): Money {
        if (typeof props.currency !== 'string' ||
            !CURRENCY_REGEX.test(props.currency)) {
            throw new InvalidMoneyError(`Invalid currency: ${props.currency}`);
        }
        if (typeof props.amount !== 'string' || !AMOUNT_REGEX.test(props.amount)) {
            throw new InvalidMoneyError(`Invalid amount: ${props.amount}`);
        }
        return new Money(new Decimal(props.amount), props.currency);
    }
    add(other: Money): Money {
        this.assertSameCurrency(other);
        return new Money(this.value.plus(other.value),
            this.currency);
    }
    static zero(currency: string): Money {
        return Money.from({ amount: '0.00', currency });

    }
    subtract(other: Money): Money {
        this.assertSameCurrency(other);
        return new Money(this.value.minus(other.value),
            this.currency);
    }
    negate(): Money {
        return new Money(this.value.negated(), this.currency);
    }

    isZero(): boolean {
        return this.value.isZero();
    }

    isPositive(): boolean {
        return this.value.greaterThan(0);
    }

    isNegative(): boolean {
        return this.value.isNegative();
    }

    isLessThan(other: Money): boolean {
        this.assertSameCurrency(other);
        return this.value.lessThan(other.value);
    }
    equals(other: Money): boolean {
        this.assertSameCurrency(other)
        return this.value.equals(other.value);
    }
    toJSON(): MoneyProps {
        return { amount: this.value.toFixed(2), currency: this.currency };
    }
    toString(): string {
        return `${this.value.toFixed(2)} ${this.currency}`;
    }

    // Segurança interno: usado por add, substract, isLessThan e equals
    private assertSameCurrency(other: Money): void {
        if (this.currency !== other.currency) {
            throw new CurrencyMismatchError(
                `Currency mismatch: ${this.currency} vs ${other.currency}`,
            );
        }
    }
}
