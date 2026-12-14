import { notify } from './tips'

type FormField = HTMLInputElement | HTMLSelectElement | HTMLTextAreaElement
function isFormField(value: unknown): value is FormField {
  return value instanceof HTMLInputElement || value instanceof HTMLSelectElement || value instanceof HTMLTextAreaElement
}

function validationMessage(field: FormField) {
  const label = field.getAttribute('aria-label') || field.labels?.[0]?.textContent?.replace(/\s*\*\s*$/, '').trim() || '此项'
  const validity = field.validity
  if (validity.valueMissing) return `请${field instanceof HTMLSelectElement ? '选择' : '填写'}${label}`
  if (validity.rangeUnderflow || validity.rangeOverflow) {
    const min = field.getAttribute('min'), max = field.getAttribute('max')
    return min && max ? `${label}需在 ${min}–${max} 之间` : min ? `${label}不能小于 ${min}` : `${label}不能大于 ${max}`
  }
  if (validity.tooLong) return `${label}最多输入 ${field.getAttribute('maxlength')} 个字符`
  if (validity.tooShort) return `${label}至少输入 ${field.getAttribute('minlength')} 个字符`
  return field.getAttribute('data-validation-message') || `${label}格式不正确，请检查后重试`
}

export function notifyFormInvalid(event: Event) {
  const field = event.target
  if (!isFormField(field)) return
  event.preventDefault()
  const first = field.form && Array.from(field.form.elements).find(item => isFormField(item) && item.willValidate && !item.validity.valid)
  if (first && first !== field) return
  notify(validationMessage(field), 'warning')
  field.focus({ preventScroll: true })
}
