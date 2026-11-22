import { render } from '@nativescript-community/solid-js';
import { Application } from '@nativescript/core';
import { document } from 'dominative';
import { startSolidApp } from '@nativescript/vite/solid-bootstrap';
import { App } from './app';

document.body.actionBarHidden = true;

startSolidApp({
  Application,
  render,
  document,
  root: App,
  rootModule: '/src/app',
});
