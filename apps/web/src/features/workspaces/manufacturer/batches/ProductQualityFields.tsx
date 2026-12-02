import { Btn, Input, Textarea } from '../../shared/ui';

const TEST_FIELDS = [
  ['laboratoryName', 'laboratory name', 160],
  ['reportNumber', 'report number', 120],
  ['testDate', 'date', 10],
  ['sampleReference', 'sample reference', 160],
  ['testedBatchReference', 'tested batch reference', 120],
  ['results', 'results', 4000],
] as const;
type TestKey = (typeof TEST_FIELDS)[number][0];
export type QualityDraft = {
  status: string;
  tests: Array<{ id: string } & Record<TestKey, string>>;
};

const label = (index: number, name: string) => `Test ${index + 1} ${name}`;

/** Mirrors PRODUCT_QUALITY_MAX_BYTES in the SSI package. */
const MAX_BYTES = 24_000;

/** First problem as [field label, message], in the wizard's check format. */
export function qualityIssue(draft: QualityDraft): [string, string] {
  const { status, tests } = draft;
  if (tests.length && !status.trim())
    return ['Quality status', 'Enter a quality status, or remove the tests.'];
  for (const [index, test] of tests.entries())
    for (const [key, name] of TEST_FIELDS)
      if (!test[key].trim()) return [label(index, name), `Enter ${label(index, name)}.`];
  const bytes = new TextEncoder().encode(JSON.stringify(qualityPayload(draft).quality ?? {}));
  if (bytes.length > MAX_BYTES)
    return [
      'Quality status',
      'Quality details are too long. Shorten the results or remove a test.',
    ];
  return ['', ''];
}

export function qualityPayload({ status, tests }: QualityDraft) {
  if (!status.trim() && !tests.length) return {};
  return {
    quality: {
      status: status.trim(),
      tests: tests.map((test) => ({
        ...test,
        ...(Object.fromEntries(TEST_FIELDS.map(([key]) => [key, test[key].trim()])) as Record<
          TestKey,
          string
        >),
      })),
    },
  };
}

export function ProductQualityFields({
  value,
  onChange,
  disabled,
}: {
  value: QualityDraft;
  onChange: (value: QualityDraft) => void;
  disabled?: boolean;
}) {
  const update = (id: string, key: TestKey, next: string) =>
    onChange({
      ...value,
      tests: value.tests.map((test) => (test.id === id ? { ...test, [key]: next } : test)),
    });
  return (
    <fieldset className="grid gap-[12px] min-w-0 border-0 p-0 mt-[16px]" disabled={disabled}>
      <legend>
        <strong>Quality (optional)</strong>
      </legend>
      <p className="m-0">
        Kept private and signed only into the credential issued for each order. It cannot be added
        or changed after registration. No documents can be attached.
      </p>
      <Input
        label="Quality status"
        maxLength={120}
        value={value.status}
        onChange={(status) => onChange({ ...value, status })}
        required={value.tests.length > 0}
      />
      {value.tests.map((test, index) => (
        <div key={test.id} className="grid gap-[8px]">
          <div className="product-wizard__fields">
            {TEST_FIELDS.slice(0, -1).map(([key, name, max]) => (
              <Input
                key={key}
                label={label(index, name)}
                type={key === 'testDate' ? 'date' : 'text'}
                maxLength={max}
                value={test[key]}
                onChange={(next) => update(test.id, key, next)}
                required
              />
            ))}
          </div>
          <Textarea
            label={label(index, 'results')}
            maxLength={4000}
            value={test.results}
            onChange={(next) => update(test.id, 'results', next)}
            required
          />
          <div className="action-row">
            <Btn
              variant="ghost"
              size="sm"
              onClick={() =>
                onChange({ ...value, tests: value.tests.filter((other) => other.id !== test.id) })
              }
            >
              Remove test {index + 1}
            </Btn>
          </div>
        </div>
      ))}
      <div className="action-row">
        <Btn
          variant="outline"
          size="sm"
          disabled={value.tests.length >= 10}
          onClick={() =>
            onChange({
              ...value,
              tests: [
                ...value.tests,
                {
                  id: crypto.randomUUID(),
                  laboratoryName: '',
                  reportNumber: '',
                  testDate: '',
                  sampleReference: '',
                  testedBatchReference: '',
                  results: '',
                },
              ],
            })
          }
        >
          Add quality test
        </Btn>
      </div>
    </fieldset>
  );
}
