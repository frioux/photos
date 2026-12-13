import { render } from "preact";
import { App } from "./App";
import { blinkWhenIdle } from "./blinkIdle";
import "./styles.css";

blinkWhenIdle();
render(<App />, document.getElementById("app")!);
