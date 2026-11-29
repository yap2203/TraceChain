// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, expect, it, vi } from 'vitest';
import { SelectField } from '../../features/workspaces/shared/ui/FormFields';
import { Select } from './Select';
import { EntityPicker } from '../../features/workspaces/shared/ui/EntityPicker';
afterEach(cleanup);

it.each(['Supplier', 'Manufacturer', 'Distributor', 'Retailer'])(
  'keeps %s location loading, failure, empty and selected states distinct',
  (role) => {
    const retry = vi.fn();
    const props = {
      label: `${role} location`,
      value: '',
      onChange: vi.fn(),
      options: [{ value: '', label: 'Select location' }],
      loadingLabel: 'Loading locations…',
      emptyLabel: 'No registered locations',
      required: true,
    };
    const view = render(<SelectField {...props} loading />);
    expect((screen.getByRole('combobox') as HTMLSelectElement).disabled).toBe(true);
    expect(screen.getByRole('status').textContent).toContain('Loading locations');
    expect(screen.queryByText('No registered locations')).toBeNull();
    view.rerender(<SelectField {...props} loadError="Locations unavailable" onRetry={retry} />);
    fireEvent.click(screen.getByRole('button', { name: 'Retry' }));
    expect(retry).toHaveBeenCalledOnce();
    expect(screen.queryByText('No registered locations')).toBeNull();
    view.rerender(<SelectField {...props} />);
    expect(screen.getByRole('option').textContent).toBe('No registered locations');
    const options = [...props.options, { value: 'warehouse', label: 'Warehouse' }];
    view.rerender(<SelectField {...props} options={options} value="warehouse" loading />);
    expect((screen.getByRole('combobox') as HTMLSelectElement).value).toBe('warehouse');
    view.rerender(<SelectField {...props} options={options} value="warehouse" />);
    expect((screen.getByRole('combobox') as HTMLSelectElement).disabled).toBe(false);
    expect(screen.getByText('*').parentElement?.textContent).toContain(`${role} location`);
  },
);

it('supports async states in the standard select and complex warehouse picker without issuing requests', () => {
  const retry = vi.fn();
  const view = render(
    <Select label="Stakeholder" loading options={[]} loadingLabel="Loading companies…" />,
  );
  expect((screen.getByRole('combobox') as HTMLSelectElement).disabled).toBe(true);
  view.rerender(
    <EntityPicker
      label="Warehouse"
      value=""
      onChange={vi.fn()}
      options={[]}
      dialogTitle="Warehouses"
      chooseLabel="Choose warehouse"
      emptyText="No registered warehouses"
      loading
      loadingLabel="Loading warehouses…"
    />,
  );
  expect(screen.queryByText('No registered warehouses')).toBeNull();
  view.rerender(
    <EntityPicker
      label="Warehouse"
      value=""
      onChange={vi.fn()}
      options={[]}
      dialogTitle="Warehouses"
      chooseLabel="Choose warehouse"
      emptyText="No registered warehouses"
      loadError="Could not load warehouses"
      onRetry={retry}
    />,
  );
  fireEvent.click(screen.getByRole('button', { name: 'Retry' }));
  expect(retry).toHaveBeenCalledOnce();
  expect(screen.queryByRole('dialog')).toBeNull();
});
