import { forwardRef, useEffect, useRef } from 'react';

export interface FormProblem {
  /** Id of the field the problem is about. The summary links to it. */
  field: string;
  /** What went wrong and how to fix it. The same text shows beside the field. */
  message: string;
}

/** The text of the problem for one field, or undefined, for showing it beside that field. */
export const problemFor = (problems: readonly FormProblem[], field: string): string | undefined =>
  problems.find((problem) => problem.field === field)?.message;

/**
 * Lists what stopped a form from being sent. The form moves focus here after a failed submit,
 * and each line links to its field.
 */
export const ErrorSummary = forwardRef<HTMLDivElement, { problems: readonly FormProblem[] }>(({ problems }, ref) => (
  <div className="error-summary" ref={ref} tabIndex={-1} role="alert" aria-labelledby="error-summary-title">
    <h3 id="error-summary-title">There is a problem</h3>
    <ul>
      {problems.map((problem) => (
        <li key={problem.field}>
          <a
            href={`#${problem.field}`}
            onClick={(event) => {
              event.preventDefault();
              document.getElementById(problem.field)?.focus();
            }}
          >
            {problem.message}
          </a>
        </li>
      ))}
    </ul>
  </div>
));
ErrorSummary.displayName = 'ErrorSummary';

/** The message under a field. It repeats the summary text, with a hidden "Error:" for screen readers. */
export const FieldError = ({ id, message }: { id: string; message?: string }) =>
  message ? (
    <p className="field-error" id={id}>
      <span className="sr-only">Error: </span>
      {message}
    </p>
  ) : null;

/**
 * Puts "Error: " in front of the page title while a form shows problems, so the failure is
 * announced when the page is read from the top, and restores the title afterwards.
 */
export function useErrorTitle(active: boolean): void {
  const base = useRef<string | null>(null);
  useEffect(() => {
    if (base.current === null) base.current = document.title.replace(/^Error: /, '');
    document.title = active ? `Error: ${base.current}` : base.current;
    return () => {
      if (base.current !== null) document.title = base.current;
    };
  }, [active]);
}
