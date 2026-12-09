// Drawer (F1): a modal panel that slides in from the right edge and fills the screen on a phone.
import { Overlay } from './Overlay.jsx';

/** @param {{ open: boolean, title: string, onClose: () => void, children: import('react').ReactNode }} props */
export function Drawer({ open, title, onClose, children }) {
  return (
    <Overlay
      open={open}
      title={title}
      onClose={onClose}
      wrapperClass="fixed inset-0 z-10 flex justify-end bg-black/50"
      panelClass="h-full w-full max-w-md overflow-y-auto bg-surface p-4 text-fg shadow-lg"
    >
      {children}
    </Overlay>
  );
}
