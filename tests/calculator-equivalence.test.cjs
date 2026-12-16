const assert = require('node:assert/strict');
const { execFileSync } = require('node:child_process');
const { readFileSync } = require('node:fs');
const path = require('node:path');
const test = require('node:test');
const vm = require('node:vm');

const baseline = '5e8c8d80fcabee8f905c8f538f6a96d58f1cdd3c';
const sources = file => [
  process.env.CALCULATOR_BASELINE_DIR
    ? readFileSync(path.join(process.env.CALCULATOR_BASELINE_DIR, file), 'utf8')
    : execFileSync('git', ['show', baseline + ':' + file], { encoding: 'utf8' }),
  readFileSync(file, 'utf8')
];
const slice = (source, start, end) => source.slice(source.indexOf(start), source.indexOf(end));

test('Shooters pH calculations, input constraints, defaults and reset match the pre-redesign implementation', t => {
  const html = sources('public/index.html');
  const fields = page => [...page.matchAll(/<input\b[^>]*\bid="ph[^"]+"[^>]*>/g)].map(match => match[0]);
  assert.deepEqual(fields(html[1]), fields(html[0]));
  const ids = fields(html[0]).map(field => field.match(/id="([^"]+)"/)[1]);
  const run = source => {
    const elements = new Map();
    const document = { getElementById(id) {
      if (!elements.has(id)) elements.set(id, { value: '', textContent: '' });
      return elements.get(id);
    } };
    const context = vm.createContext({ document });
    vm.runInContext(slice(source, 'function getNumericInputValue(', 'function createBulkTypeSelect('), context);
    const result = () => [...elements].map(([id, field]) => [id, field.value, field.textContent]);
    context.resetShooterPhCalculator();
    const defaults = result();
    const scenarios = [
      ['90091.5', '1.37', '12000', '.67', '1200', '2500'],
      ['100', '.005', '0', '2', '2.555', '.01'],
      ['-100', '2', 'not numeric', '4', '-1', 'Infinity'],
      ['999999.9', '99.99', '0.1', '0.01', '99999', '12.345'],
      ['', '', '', '', '', '']
    ].map(values => {
      ids.forEach((id, index) => { document.getElementById(id).value = values[index]; });
      context.updateShooterPhCalculator();
      return { values, outputs: result().filter(([, , output]) => output !== '') };
    });
    context.resetShooterPhCalculator();
    assert.deepEqual(result(), defaults);
    return { defaults, scenarios };
  };
  const [before, after] = sources('public/app.js').map(run);
  assert.deepEqual(after, before);
  if (process.env.CALCULATOR_REPORT === '1') t.diagnostic(JSON.stringify(after.scenarios));
});

test('Quantity Calculator conversion factors, totals, validation and reset match the pre-redesign implementation', t => {
  const [baselineSource, currentSource] = sources('public/app.js');
  const calculate = source => {
    const end = source.indexOf('\n}', source.indexOf('function clearCalculator(')) + 2;
    const fullBlock = slice(source, 'const bulkTypes =', 'async function load()') +
      source.slice(source.indexOf('function getNumberFromRow('), end);
    const grandTotal = { textContent: '' };
    let rows = [], linked;
    const document = {
      querySelectorAll: () => rows,
      getElementById: id => id === 'calcRows' ? { set innerHTML(value) { rows = []; } } : grandTotal
    };
    const makeRow = (factor, value) => {
      const fields = { '.calc-bulk-type': { options: [{ dataset: { bulkValue: factor } }], selectedIndex: 0 },
        '.calc-bulk-count': { value }, '.calc-row-total': {} };
      return { querySelector: selector => fields[selector] };
    };
    const context = vm.createContext({ document, calculatorLinkedToQty: true,
      syncCalculatorTotalToQty: value => { linked = value; },
      addCalcRow: () => { rows.push(makeRow(40, '')); context.updateCalculator(); } });
    vm.runInContext(fullBlock, context);
    const factors = JSON.parse(vm.runInContext('JSON.stringify(bulkTypes)', context));
    const scenarios = [
      factors.map(({ value }) => [value, '2']),
      [[12.6, '3.5'], [100, '0'], [40, '']],
      [[168, 'invalid'], [50, 'Infinity'], [1, '-1']],
      [[1, '1000000'], [12.6, '.125']]
    ].map(input => {
      rows = input.map(([factor, count]) => makeRow(factor, count));
      context.updateCalculator();
      return { input, total: grandTotal.textContent, linked,
        rows: rows.map(row => row.querySelector('.calc-row-total').value) };
    });
    context.clearCalculator();
    return { factors, scenarios, reset: [rows.length, grandTotal.textContent, linked] };
  };
  const result = calculate(currentSource);
  assert.deepEqual(result, calculate(baselineSource));
  if (process.env.CALCULATOR_REPORT === '1') t.diagnostic(JSON.stringify(result));
});
