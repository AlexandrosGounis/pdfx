import { useCallback } from 'react'
import type { ElementState } from '../app/useElements'
import type { FormState } from '../app/useFormValues'
import type { MarkState } from '../app/useMarks'
import type { Collection } from '../app/useCollection'
import type { WorkspaceAnnotations, WorkspaceBridge } from './types'

type AnnotationBridge = Pick<
  WorkspaceBridge,
  'readAnnotations' | 'showAnnotations' | 'readPageSources'
>

export function useWorkspaceAnnotations(
  collection: Collection,
  markState: MarkState,
  elementState: ElementState,
  formState: FormState
): AnnotationBridge {
  const { docsRef } = collection
  const { marksRef, replaceMarks } = markState
  const { elementsRef, replaceElements } = elementState
  const { valuesRef, replaceValues } = formState

  const readAnnotations = useCallback(
    (): WorkspaceAnnotations => ({
      marks: marksRef.current,
      elements: elementsRef.current,
      formValues: valuesRef.current
    }),
    [marksRef, elementsRef, valuesRef]
  )

  const showAnnotations = useCallback(
    (annotations: WorkspaceAnnotations) => {
      replaceMarks(annotations.marks)
      replaceElements(annotations.elements)
      replaceValues(annotations.formValues)
    },
    [replaceMarks, replaceElements, replaceValues]
  )

  const readPageSources = useCallback(
    () =>
      Object.fromEntries(
        docsRef.current.flatMap((doc) => doc.pages.map((page) => [page.id, page.source.id]))
      ),
    [docsRef]
  )

  return { readAnnotations, showAnnotations, readPageSources }
}
