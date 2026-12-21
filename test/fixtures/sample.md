---
title: PageBeacon Sample Fixture
---

# PageBeacon Sample

This self-contained fixture exercises headings, paragraphs, display and inline
math, tables, fenced code, block quotes, and lists so the paged layout and MCP
tests do not depend on an external book file.

For a first recurrence, suppose $T_0 = 0$ and

$$
T_n \le 2T_{n-1}+1, \qquad n > 0.
$$

Expanding a few terms suggests $T_n = 2^n - 1$, and induction confirms it.

## Section 1

Reading one screen at a time keeps each unit of context small and predictable.
A page is defined by the visible viewport rather than by source line numbers.

$$
S_n = 1 + 2 + \cdots + n = \frac{n(n+1)}{2}.
$$

| $n$ | $S_n$ | $2^n - 1$ |
| ---: | ---: | ---: |
| 1 | 1 | 1 |
| 2 | 3 | 3 |
| 3 | 6 | 7 |
| 4 | 10 | 15 |
| 5 | 15 | 31 |

- Semantic blocks stay together when they fit on one page.
- Formulas such as $a^2 + b^2 = c^2$ render with KaTeX.
- Tables and code blocks are never split across pages.

```python
def tower(n: int) -> int:
    return (1 << n) - 1
```

> **Margin note**
>
> - A block quote is also a semantic block.
> - Short quotes can carry side remarks without interrupting the main text.

## Section 2

When a document is longer than the viewport, extra content flows into a new
column. The page model records which top-level blocks belong to each page and
which blocks continue from the previous page.

$$
\sum_{k=1}^{n} k^2 = \frac{n(n+1)(2n+1)}{6}.
$$

The formula above is another display block that must stay intact on one page.

| $k$ | $k^2$ | $k^3$ |
| ---: | ---: | ---: |
| 1 | 1 | 1 |
| 2 | 4 | 8 |
| 3 | 9 | 27 |
| 4 | 16 | 64 |
| 5 | 25 | 125 |

- Inline math like $x_{k+1} = 2x_k + 1$ is rendered in place.
- Lists remain one semantic block while they fit.
- Long documents simply gain more pages.

```javascript
const next = (n) => 2 * n + 1;
```

## Section 3

A page boundary may fall inside a long paragraph. In that case both adjacent
pages include the full paragraph block and flag the continuation so an AI
assistant can understand the overlap.

$$
\prod_{k=1}^{n} k = n!.
$$

Factorials grow quickly, which makes them useful for testing formula widths.

| $n$ | $n!$ | $\log_2 n!$ |
| ---: | ---: | ---: |
| 1 | 1 | 0 |
| 2 | 2 | 1 |
| 3 | 6 | 2.6 |
| 4 | 24 | 4.6 |
| 5 | 120 | 6.9 |

- Blocks are identified by a stable id derived from their source line.
- Resizing the window re-paginates the document.
- The current block stays visible after a resize when possible.

```bash
npm run build
```

## Section 4

Summaries let a reader inspect many pages without loading all their content.
Each summary line starts with a short plain-text preview of that page.

$$
\binom{n}{k} = \frac{n!}{k!(n-k)!}.
$$

Binomial coefficients appear often in counting arguments.

| $n$ | $\binom{n}{0}$ | $\binom{n}{1}$ | $\binom{n}{2}$ |
| ---: | ---: | ---: | ---: |
| 1 | 1 | 1 | 0 |
| 2 | 1 | 2 | 1 |
| 3 | 1 | 3 | 3 |
| 4 | 1 | 4 | 6 |
| 5 | 1 | 5 | 10 |

- A summary is cheaper than reading every page in full.
- The current page is marked in the summary output.
- Files are matched by full path, basename, or suffix.

> **Margin note**
>
> - Keep tool descriptions short and let project rules carry workflows.

## Section 5

The state file is written atomically after layout and page changes. An external
MCP server reads it on demand, so no long-lived shared memory is needed.

$$
F_n = F_{n-1} + F_{n-2}, \qquad F_0 = 0,\ F_1 = 1.
$$

The Fibonacci recurrence produces a rapidly growing sequence.

| $n$ | $F_n$ | $\varphi^n / \sqrt{5}$ |
| ---: | ---: | ---: |
| 5 | 5 | 2.2 |
| 6 | 8 | 3.6 |
| 7 | 13 | 5.8 |
| 8 | 21 | 9.4 |
| 9 | 34 | 15.2 |

- State is stored under the user's home directory.
- The location can be overridden for tests.
- Atomic renames avoid partially written files.

```json
{ "version": 1, "files": {} }
```

## Section 6

Normal text can mix words and formulas such as $e^{i\pi} + 1 = 0$ without
forcing a line break. Display math gets its own block.

$$
e^{i\theta} = \cos\theta + i\sin\theta.
$$

Euler's formula connects exponentials and trigonometry.

| $\theta$ | $\cos\theta$ | $\sin\theta$ |
| ---: | ---: | ---: |
| 0 | 1 | 0 |
| $\pi/6$ | $\sqrt{3}/2$ | $1/2$ |
| $\pi/4$ | $\sqrt{2}/2$ | $\sqrt{2}/2$ |
| $\pi/3$ | $1/2$ | $\sqrt{3}/2$ |
| $\pi/2$ | 0 | 1 |

- Math blocks are parsed with markdown-it and KaTeX.
- Display delimiters use double dollar signs.
- Inline delimiters use single dollar signs.

```typescript
type Page = { page: number; markdown: string };
```

## Section 7

Headings should not be stranded at the bottom of a page without their content.
The layout treats headings as blocks with break-after constraints.

$$
\gcd(a, b) = \gcd(b, a \bmod b).
$$

Euclid's algorithm terminates because the remainder strictly decreases.

| $a$ | $b$ | $\gcd(a,b)$ |
| ---: | ---: | ---: |
| 12 | 18 | 6 |
| 35 | 64 | 1 |
| 48 | 60 | 12 |
| 81 | 27 | 27 |
| 100 | 75 | 25 |

- Tables with alignment markers render cleanly.
- Inline code like `npm run test` stays inline.
- Code fences keep their language hint.

> **Margin note**
>
> - A good reader gets out of the way of the text.

## Section 8

Navigation supports arrow keys, page up and down, space, home and end, mouse
wheel, and direct entry of a page number.

$$
a^2 + b^2 = c^2.
$$

The Pythagorean theorem is a familiar identity.

| $a$ | $b$ | $c$ |
| ---: | ---: | ---: |
| 3 | 4 | 5 |
| 5 | 12 | 13 |
| 8 | 15 | 17 |
| 7 | 24 | 25 |
| 20 | 21 | 29 |

- Keyboard shortcuts are listed in the tooltips.
- The page input accepts a number followed by Enter.
- The copy button copies the current page as Markdown.

```css
#clip { overflow: hidden; }
```

## Section 9

A viewport can change size at any time. Re-pagination happens automatically,
and the previously visible block is used as an anchor.

$$
\int_0^1 x^n\,dx = \frac{1}{n+1}.
$$

This integral gives a simple family of rational numbers.

| $n$ | $\int_0^1 x^n dx$ |
| ---: | ---: |
| 0 | 1 |
| 1 | 1/2 |
| 2 | 1/3 |
| 3 | 1/4 |
| 4 | 1/5 |

- Column width tracks the viewport width.
- Column height tracks the viewport height.
- The flow is translated horizontally between pages.

```html
<main id="stage"><div id="clip"></div></main>
```

## Section 10

This is another paragraph that ensures the fixture has enough prose to cross
several page boundaries when rendered in a typical editor window.

$$
\lim_{n\to\infty}\left(1 + \frac{1}{n}\right)^n = e.
$$

The limit defines the base of the natural logarithm.

| $n$ | $(1 + 1/n)^n$ |
| ---: | ---: |
| 1 | 2.000 |
| 2 | 2.250 |
| 3 | 2.370 |
| 4 | 2.441 |
| 5 | 2.488 |

- Each page has a one-based page number.
- The header reports the file path and position.
- The body contains the complete Markdown of the page.

## Section 11

Reading context should be fetched from PageBeacon rather than scanned from a
long file. One page is usually a few kilobytes.

$$
\log_2 n \le n \qquad \text{for all } n \ge 1.
$$

Logarithms grow more slowly than any positive power.

| $n$ | $\log_2 n$ | $n$ |
| ---: | ---: | ---: |
| 1 | 0 | 1 |
| 2 | 1 | 2 |
| 4 | 2 | 4 |
| 8 | 3 | 8 |
| 16 | 4 | 16 |

- Prefer the current page tool when discussing what is on screen.
- Fetch specific pages when the user asks for a page number.
- Use the page list to understand the document structure.

## Section 12

The final section closes the loop with a short checklist. Everything in the
fixture should round-trip through the page model without losing formulas,
tables, quotes, lists, or code blocks.

$$
\Pr(A \cup B) = \Pr(A) + \Pr(B) - \Pr(A \cap B).
$$

This inclusion-exclusion identity is a useful final formula.

| $n$ | $2^n$ | $\binom{n}{0}+\cdots+\binom{n}{n}$ |
| ---: | ---: | ---: |
| 1 | 2 | 2 |
| 2 | 4 | 4 |
| 3 | 8 | 8 |
| 4 | 16 | 16 |
| 5 | 32 | 32 |

- Fixture includes twelve sections.
- Each section has math, a table, a list, and prose.
- End of the sample document.
