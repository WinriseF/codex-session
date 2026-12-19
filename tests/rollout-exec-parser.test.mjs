import assert from 'node:assert/strict'
import { it, describe } from 'node:test'
import { decodeExecSource } from '../dist/audit/index.js'
describe('decodeExecSource', () => {
  it('静态展开常量、模板字符串和 Promise.all', () => {
    const result = decodeExecSource(
      `
			const root = 'src'
			const files = ['a', 'b']
			await tools.exec_command({ cmd: 'rg todo ' + root })
			await Promise.all(files.map(name => tools.apply_patch({ patch: \`*** Add File: \${root}/\${name}.txt\` })))
		`,
      'outer'
    )
    assert.deepEqual(
      result.calls.map((call) => call.id),
      ['outer:0', 'outer:1', 'outer:2']
    )
    assert.deepEqual(result.calls[0].input, { cmd: 'rg todo src' })
    assert.deepEqual(result.calls[2].input, { patch: '*** Add File: src/b.txt' })
  })
  it('不会把注释、字符串或动态属性当成可证明调用', () => {
    const result = decodeExecSource(
      `
			const text = "tools.apply_patch({ patch: 'fake' })"
			// tools.exec_command({ cmd: 'fake' })
			const name = externalValue
			await tools[name]({ dangerous: true })
		`,
      'outer'
    )
    assert.equal(result.calls.length, 0)
  })
  it('不执行任意函数或构造器', () => {
    const result = decodeExecSource(
      `
			globalThis.compromised = true
			new Function('return tools.exec_command({cmd: "bad"})')()
			eval('tools.apply_patch({patch: "bad"})')
		`,
      'outer'
    )
    assert.equal(result.calls.length, 0)
  })
})

describe('Rust static decoder and Acorn boundary', () => {
  it('keeps String.raw spelling even when the unused cooked value contains an unpaired surrogate', () => {
    const source = 'const pattern=String.raw`[\\uD800-\\uDFFF]`; tools.scan({pattern})'
    const result = decodeExecSource(source, 'id')
    assert.deepEqual(result.diagnostics, [])
    assert.deepEqual(result.calls[0].input, { pattern: '[\\uD800-\\uDFFF]' })
  })
  it('keeps evaluation order, JavaScript array indices, undefined and non-finite values', () => {
    const source = `const data={b:'β',10:'x',2:'y',a:1};
      const values=Object.entries(data).map(([k,v])=>k+':'+v)
      const nested={missing:unknown,arr:[undefined,null,+'no',{bad:+'Infinity'}]}
      tools.record({values,nested,s:JSON.stringify(nested),numbers:JSON.stringify([1e-7,1e21,-0])})`
    const result = decodeExecSource(source, 'id')
    assert.deepEqual(result.calls[0].input, {
      values: ['2:y', '10:x', 'b:β', 'a:1'],
      nested: { missing: undefined, arr: [undefined, null, NaN, { bad: Infinity }] },
      s: '{"arr":[null,null,null,{"bad":null}]}',
      numbers: '[1e-7,1e+21,0]'
    })
  })
  it('handles nested helper parsing as a transaction, preserves UTF-16 offsets and isolates standalone calls', () => {
    const source = `store('part','name=>tools.read_file({path:name})')
      store('next',"name=>eval(load('part'))(name)")
      text('🦀')
      await eval(load('next'))('目录/甲')
    `
    const result = decodeExecSource(source, 'cell')
    const site = "eval(load('next'))('目录/甲')"
    assert.deepEqual(result.calls[0], {
      name: 'read_file',
      id: 'cell:0',
      ordinal: 0,
      input: { path: '目录/甲' },
      inputSource: '{path:name}',
      fromStore: true,
      start: source.indexOf(site),
      end: source.indexOf(site) + site.length,
      source: site
    })
    assert.equal(decodeExecSource(site, 'cell2').calls.length, 0)
  })
  it('declines unsupported expressions without invoking hidden branches or materializing functions', () => {
    const result = decodeExecSource(
      `const fn=()=>tools.hidden();if(external)tools.branch();
      const row={x:unknown,...{ok:1},__proto__:{bad:true},other:fn}
      tools.save(row)`,
      'outer'
    )
    assert.deepEqual(
      result.calls.map((c) => c.name),
      ['save']
    )
    assert.deepEqual(result.calls[0].input, { x: undefined, ok: 1, other: undefined })
    assert.deepEqual(result.diagnostics, ['EXEC_UNRESOLVED:2'])
  })
})

describe('static interpreter limits', () => {
  it('recognizes shadowing in object, array and parameter patterns with unknown sources', () => {
    for (const script of [
      'tools.bad(); const {nested:{tools}}=external',
      'const [tools]=external;tools.bad()',
      'const fn=({tools})=>tools.bad(); fn(external)'
    ])
      assert.deepEqual(decodeExecSource(script, 't').calls, [])
  })
  it('caps nested arguments even if they resolve before the outer call', () => {
    const result = decodeExecSource('tools.ok();'.repeat(127) + 'tools.outer(tools.inner())', 't')
    assert.equal(result.calls.length, 128)
    assert.equal(result.calls.at(-1).name, 'inner')
  })
  it('handles large and deep ASTs and overflowing numeric literals without traps', () => {
    const input = 'const text="🧩"; tools.x([' + Array(6000).fill('text').join(',') + '])'
    assert.equal(decodeExecSource(input, 't').calls[0].input.length, 6000)
    assert.equal(decodeExecSource('tools.x(1e400)', 't').calls[0].input, Infinity)
    assert.deepEqual(decodeExecSource('tools.x(' + '!'.repeat(250) + 'true)', 't').diagnostics, [
      'EXEC_LIMIT'
    ])
  })
})

it('unknown conditional writes only invalidate matching store keys within helpers', () => {
  for (const [key, binding] of [
    ["'job:'+suffix", 'suffix'],
    ['dest', 'dest']
  ]) {
    const data = `store('other','path=>tools.read_file({path})');
      store('job:a','old');
      store('change',"(${binding})=>{if(external)store(${key},'new')}");
      eval(load('change'))('${binding === 'dest' ? 'job:a' : 'a'}');
      eval(load('other'))('demo');
      tools.report({value:load('job:a')})`
    const decoded = decodeExecSource(data, 'outer')
    assert.deepEqual(
      decoded.calls.map((c) => [c.name, c.input]),
      [
        ['read_file', { path: 'demo' }],
        ['report', { value: undefined }]
      ]
    )
  }
})

it('a conditional indexed write cannot discard the helper that shares its key prefix', () => {
  const data = `store('task', "i=>{if(unknown)store('task'+i,{});tools.read_file({path:'demo'})}");
 store('task1','a');store('task2','b')
 eval(load('task'))(1)
 eval(load('task'))(1)
 tools.report({one:load('task1'),two:load('task2')})`
  const { calls } = decodeExecSource(data, 'x')
  assert.deepEqual(
    calls.map((c) => c.name),
    ['read_file', 'read_file', 'report']
  )
  assert.deepEqual(calls.at(-1).input, { one: undefined, two: 'b' })
})
