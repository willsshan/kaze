import { createRoot } from 'react-dom/client';
import { App } from './App.tsx';
import { Quick } from './quick.tsx';
import { initTheme } from './theme.tsx';
import { SoraBackdrop } from './sora.tsx';
import './styles.css';
import './todos.css';
import './sora.css';
import './prism.css';

// 同一份页面：#quick 是快速唤起的小窗口，其余是主窗口
const isQuick = location.hash === '#quick';
document.documentElement.classList.toggle('quick-root', isQuick);
// 按平台调整样式：Windows 右上角要给系统的窗口按钮留位置
document.documentElement.classList.add(window.kaze.platform === 'darwin' ? 'mac' : window.kaze.platform === 'win32' ? 'win' : 'linux');
// 主题在第一次画页面之前套上。
initTheme();
createRoot(document.getElementById('root')!).render(isQuick ? <Quick /> : <><SoraBackdrop /><App /></>);
