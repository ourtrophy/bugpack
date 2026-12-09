// 歡迎頁入口（S6）：首次安裝時由 SW 開啟一次
import { render } from 'preact';
import { t } from '../shared/i18n.ts';
import { WelcomePage } from './WelcomePage.tsx';
import './welcome.css';

document.title = t('welcomeDocTitle');
// lang 跟著實際顯示的字串語系（影響字型選擇與輔助技術朗讀）。
// 不用 chrome.i18n.getUILanguage()：擴充功能頁面上它可能回報 en-US，與實際載入的 zh_TW 字串不一致
const lang = t('welcomeHtmlLang');
if (lang !== 'welcomeHtmlLang') document.documentElement.lang = lang;

const app = document.getElementById('app');
if (app) render(<WelcomePage />, app);
