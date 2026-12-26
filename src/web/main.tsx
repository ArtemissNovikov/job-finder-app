import { StrictMode } from 'react';
import { createRoot } from 'react-dom/client';
import { App } from './App.tsx';
import { PrintResume } from './Resume.tsx';
import './styles.css';
import { applyTheme, savedTheme } from './common.tsx';

// Тема (08 UI-03): тёмная по умолчанию, выбор — в браузере, до первой отрисовки.
applyTheme(savedTheme());

const params = new URLSearchParams(location.search);
const printVacancy = params.get('print') === 'resume' ? Number(params.get('vacancy')) : null;

const root = document.getElementById('root');
if (!root) throw new Error('На странице нет #root');

createRoot(root).render(
  printVacancy ? (
    <PrintResume vacancyId={printVacancy} fit={params.get('fit') === '1'} />
  ) : (
    <StrictMode>
      <App />
    </StrictMode>
  ),
);
