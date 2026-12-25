// Dialog (F1): a centred modal.
import { Overlay } from './Overlay.jsx';

/** @param {{ open: boolean, title: string, onClose: () => void, children: import('react').ReactNode, dismissible?: boolean }} props */
export function Dialog({ open, title, onClose, children, dismissible = true }) {
  return (
    <Overlay
      open={open}
      title={title}
      onClose={onClose}
      dismissible={dismissible}
      wrapperClass="fixed inset-0 z-10 flex items-center justify-center bg-black/50 p-4"
      panelClass="w-full max-w-md rounded bg-surface p-4 text-fg shadow-lg"
    >
      {children}
    </Overlay>
  );
}
