const {test}=require('node:test'),assert=require('node:assert/strict');
const {parse,format,storedAlternates,unique}=require('../public/product-name-list');
test('comma and pasted newline lists trim whitespace, omit blanks and deduplicate by matching name',()=>{
  assert.deepEqual(parse(' Alpha, , Beta\nALPHA\r\n beta , Gamma '),['Alpha','Beta','Gamma']);
  assert.deepEqual(unique([' A  B ','a b','C']),['A  B','C']);
});
test('literal commas and quotes round-trip through the editor',()=>{
  const names=['Product, Inc.','12" label','Normal'];
  assert.equal(format(names),'"Product, Inc.", "12"" label", Normal');
  assert.deepEqual(parse(format(names)),names);
  assert.deepEqual(parse('"Product, Inc.", "product, inc."\nOther'),['Product, Inc.','Other']);
  assert.throws(()=>parse('"Unclosed, name'),/quotation/);
});
test('legacy alternate-name text keeps literal commas and interprets existing separators only',()=>{
  const names=storedAlternates('Product, Inc.; Second\nThird| second');
  assert.deepEqual(names,['Product, Inc.','Second','Third']);
  assert.deepEqual(parse(format(names)),names);
});
