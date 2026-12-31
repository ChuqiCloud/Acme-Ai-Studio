import { StrictMode } from 'react';
import { createRoot } from 'react-dom/client';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { App } from './App';
import './styles.css';
import './styles-theme.css';
import './styles-update.css';
import './styles-chat.css';

const client = new QueryClient({
  defaultOptions: {
    queries: {
      // The studio is an editing surface: a refocus refetches, but a failed request is not retried
      // silently because a quoted price must never look fresh when it is not.
      retry: false,
      refetchOnWindowFocus: true,
      staleTime: 3_000,
    },
  },
});

createRoot(document.getElementById('root') as HTMLElement).render(
  <StrictMode>
    <QueryClientProvider client={client}>
      <App />
    </QueryClientProvider>
  </StrictMode>,
);
