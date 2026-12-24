import { createRoot } from 'react-dom/client';
import { ThemeProvider } from 'next-themes';
import App from './App';
import './index.css';

const root = document.getElementById('root');
if (!root) throw new Error('Missing #root element');

createRoot(root).render(
  <ThemeProvider
    attribute={['class', 'data-theme']}
    defaultTheme="system"
    enableSystem
    themes={['light', 'dark']}
    storageKey="htk-theme"
    disableTransitionOnChange={false}
  >
    <App />
  </ThemeProvider>,
);
