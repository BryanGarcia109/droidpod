// En release no abre consola de Windows.
#![cfg_attr(not(debug_assertions), windows_subsystem = "windows")]

fn main() {
    droidpod_lib::run()
}
