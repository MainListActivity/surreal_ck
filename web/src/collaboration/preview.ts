import { mount } from "svelte";
import Client from "./Client.svelte";
import "./client.css";

const target = document.getElementById("app");
if (!target) throw new Error("#app not found");
mount(Client, { target });
window.dispatchEvent(new Event("ck:mounted"));
