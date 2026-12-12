import { render } from 'preact';
import { App } from './App';
import './ui/base.css';
import './ui/primitives.css';
import './style.css';

render(<App />, document.getElementById('root')!);
