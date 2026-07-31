import { useCallback, useRef, useState } from 'react'
import type { FieldValue, FormValuesBySource } from '../forms/types'

export interface FormSourceReplacement {
  fromSourceId: string
  toSourceId: string
}

export function migrateFormValuesForSourceReplacements(
  valuesRef: { current: FormValuesBySource },
  setValues: (values: FormValuesBySource) => void,
  replacements: readonly FormSourceReplacement[]
): FormValuesBySource {
  const current = valuesRef.current
  let next = current
  for (const { fromSourceId, toSourceId } of replacements) {
    const sourceValues = current[fromSourceId]
    if (!sourceValues || fromSourceId === toSourceId) continue
    if (next === current) next = { ...current }
    next[toSourceId] = { ...sourceValues }
  }
  if (next !== current) {
    valuesRef.current = next
    setValues(next)
  }
  return next
}

export function useFormValues() {
  const [values, setValues] = useState<FormValuesBySource>({})
  const valuesRef = useRef(values)
  valuesRef.current = values

  const setFieldValue = useCallback((sourceId: string, fieldName: string, value: FieldValue) => {
    const map = valuesRef.current
    const source = map[sourceId] ?? {}
    const next = { ...map, [sourceId]: { ...source, [fieldName]: value } }
    valuesRef.current = next
    setValues(next)
  }, [])

  const migrateSourceValues = useCallback(
    (replacements: readonly FormSourceReplacement[]) =>
      migrateFormValuesForSourceReplacements(valuesRef, setValues, replacements),
    []
  )

  return { values, valuesRef, setFieldValue, migrateSourceValues }
}

export type FormState = ReturnType<typeof useFormValues>
