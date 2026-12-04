import "./fixture.css";
import { mount } from "svelte";
import Fixture from "./fixture.svelte";

mount(Fixture, { target: document.getElementById("app")! });
