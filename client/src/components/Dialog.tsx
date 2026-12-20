import React, { useId, useRef } from 'react';
import { X } from 'lucide-react';
import { useDialog } from '../utils/useDialog.js';

interface DialogProps {
  title: string;
  onClose: () => void;
  children: React.ReactNode;
  footer?: React.ReactNode;
  /** Element that gets focus when the dialog opens. Defaults to the first control. */
  initialFocusRef?: React.RefObject<HTMLElement | null>;
  /** Gets focus on close when the control that opened the dialog has since been removed. */
  fallbackFocusRef?: React.RefObject<HTMLElement | null>;
  wide?: boolean;
}

/**
 * The console's dialog: same markup and classes as the API key and invite
 * dialogs, with focus moved in, Tab kept inside, Escape to close and focus
 * returned to the opener (see useDialog).
 */
export const Dialog: React.FC<DialogProps> = ({ title, onClose, children, footer, initialFocusRef, fallbackFocusRef, wide }) => {
  const dialogRef = useRef<HTMLDivElement>(null);
  const titleId = useId();
  useDialog(true, dialogRef, onClose, initialFocusRef, fallbackFocusRef);

  return (
    <div className="modal-overlay" onClick={onClose}>
      <div
        className={`modal-content${wide ? ' modal-wide' : ''}`}
        ref={dialogRef}
        role="dialog"
        aria-modal="true"
        aria-labelledby={titleId}
        onClick={(e) => e.stopPropagation()}
      >
        <div className="modal-header">
          <h3 id={titleId}>{title}</h3>
          <button type="button" className="modal-close" onClick={onClose} aria-label="Close">
            <X size={18} aria-hidden="true" />
          </button>
        </div>
        <div className="modal-body">
          {children}
          {footer && <div className="modal-footer">{footer}</div>}
        </div>
      </div>
    </div>
  );
};

interface ConfirmDialogProps {
  title: string;
  confirmLabel: string;
  cancelLabel?: string;
  /** Hide the confirm button when the action is not possible, leaving only the explanation. */
  blocked?: boolean;
  busy?: boolean;
  fallbackFocusRef?: React.RefObject<HTMLElement | null>;
  onConfirm: () => void;
  onClose: () => void;
  children: React.ReactNode;
}

export const ConfirmDialog: React.FC<ConfirmDialogProps> = ({
  title,
  confirmLabel,
  cancelLabel = 'Cancel',
  blocked,
  busy,
  fallbackFocusRef,
  onConfirm,
  onClose,
  children,
}) => (
  <Dialog
    title={title}
    onClose={onClose}
    fallbackFocusRef={fallbackFocusRef}
    footer={
      <>
        <button type="button" className="btn btn-secondary" onClick={onClose}>
          {blocked ? 'Close' : cancelLabel}
        </button>
        {!blocked && (
          <button type="button" className="btn btn-primary" onClick={onConfirm} disabled={busy}>
            {confirmLabel}
          </button>
        )}
      </>
    }
  >
    {children}
  </Dialog>
);
