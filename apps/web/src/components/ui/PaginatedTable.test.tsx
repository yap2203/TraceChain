// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen, within } from '@testing-library/react';
import { afterEach, expect, it } from 'vitest';
import { useState } from 'react';
import { PaginatedRecords, PaginationBar, usePagination } from './PaginatedTable';

afterEach(cleanup);

function List({ total = 34 }: { total?: number }) {
  const [query, setQuery] = useState('');
  const [view, setView] = useState('list');
  const [tab, setTab] = useState('ingredients');
  const records = Array.from({ length: total }, (_, index) => `Record ${index + 1}`).filter(
    (name) => name.toLowerCase().includes(query.toLowerCase()),
  );
  const pagination = usePagination(records, query, tab);
  return (
    <>
      <input aria-label="Search" value={query} onChange={(event) => setQuery(event.target.value)} />
      <button onClick={() => setView(view === 'list' ? 'grid' : 'list')}>Switch view</button>
      <button onClick={() => setTab(tab === 'ingredients' ? 'products' : 'ingredients')}>
        Switch tab
      </button>
      <div data-testid="records" className={view}>
        {records.slice(pagination.start, pagination.end).map((name) => (
          <p key={name}>{name}</p>
        ))}
      </div>
      <PaginationBar pagination={pagination} />
    </>
  );
}

it.each([0, 1, 10, 34])(
  'shows a correct footer for %i results, including empty and single pages',
  (total) => {
    render(<List total={total} />);
    expect(screen.getByRole('combobox', { name: 'Records per page' })).toHaveProperty(
      'value',
      '10',
    );
    expect(screen.getAllByRole('option').map((item) => item.textContent)).toEqual([
      '10',
      '25',
      '50',
    ]);
    expect(screen.getByRole('status').textContent).toBe(
      `${total ? 1 : 0}–${Math.min(10, total)} of ${total}`,
    );
    expect(screen.getByRole('button', { name: 'Previous page' })).toHaveProperty('disabled', true);
    expect(screen.getByRole('button', { name: 'Next page' })).toHaveProperty(
      'disabled',
      total <= 10,
    );
    expect(screen.getByText(`Page 1 of ${Math.max(1, Math.ceil(total / 10))}`)).toBeTruthy();
  },
);

it('pages real rows, preserves the page across views and resets for search and page-size changes', () => {
  render(<List />);
  fireEvent.click(screen.getByRole('button', { name: 'Next page' }));
  expect(screen.getByRole('status').textContent).toBe('11–20 of 34');
  fireEvent.click(screen.getByRole('button', { name: 'Switch view' }));
  expect(screen.getByText('Page 2 of 4')).toBeTruthy();
  expect(within(screen.getByTestId('records')).queryByText('Record 1')).toBeNull();
  fireEvent.change(screen.getByRole('combobox'), { target: { value: '25' } });
  expect(screen.getByRole('status').textContent).toBe('1–25 of 34');
  fireEvent.click(screen.getByRole('button', { name: 'Next page' }));
  fireEvent.change(screen.getByRole('textbox'), { target: { value: 'Record 1' } });
  expect(screen.getByRole('status').textContent).toBe('1–11 of 11');
  // Changing a query must reset even when it matches exactly the same records.
  fireEvent.change(screen.getByRole('combobox'), { target: { value: '10' } });
  fireEvent.click(screen.getByRole('button', { name: 'Next page' }));
  fireEvent.change(screen.getByRole('textbox'), { target: { value: 'record 1' } });
  expect(screen.getByText('Page 1 of 2')).toBeTruthy();
});

it('clamps after refresh and does not resurrect an out-of-range page when records grow', () => {
  const { rerender } = render(<List />);
  for (let index = 0; index < 3; index++)
    fireEvent.click(screen.getByRole('button', { name: 'Next page' }));
  rerender(<List total={12} />);
  expect(screen.getByRole('status').textContent).toBe('11–12 of 12');
  rerender(<List total={34} />);
  expect(screen.getByText('Page 2 of 4')).toBeTruthy();
});

it('keeps tabs independent without sharing their selected page or page size', () => {
  render(<List />);
  fireEvent.click(screen.getByRole('button', { name: 'Next page' }));
  fireEvent.click(screen.getByRole('button', { name: 'Switch tab' }));
  expect(screen.getByText('Page 1 of 4')).toBeTruthy();
  fireEvent.change(screen.getByRole('combobox'), { target: { value: '25' } });
  fireEvent.click(screen.getByRole('button', { name: 'Switch tab' }));
  expect(screen.getByText('Page 2 of 4')).toBeTruthy();
  expect(screen.getByRole('combobox')).toHaveProperty('value', '10');
});

it('uses the same footer for card/grid consumers and places it after the records', () => {
  render(
    <PaginatedRecords records={['a', 'b']}>
      {(page) => (
        <div data-testid="cards">
          {page.map((name) => (
            <article key={name}>{name}</article>
          ))}
        </div>
      )}
    </PaginatedRecords>,
  );
  expect(
    screen.getByTestId('cards').compareDocumentPosition(screen.getByRole('combobox')) &
      Node.DOCUMENT_POSITION_FOLLOWING,
  ).toBeTruthy();
  expect(screen.getByRole('status').textContent).toBe('1–2 of 2');
});
