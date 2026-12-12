export function check(ok, code = 'INVALID_ARGUMENT', status = 400) {
  if (!ok) throw Object.assign(new Error(code), { code, status })
}

export function fields(input, allowed) {
  check(input && typeof input === 'object' && !Array.isArray(input))
  check(Object.keys(input).every(key => allowed.includes(key)))
}

export function isId(value) {
  return typeof value === 'string' && /^[A-Za-z0-9_.:-]{1,128}$/.test(value)
}
