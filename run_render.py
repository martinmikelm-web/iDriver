import os
import threading
import time

from gunicorn.app.base import BaseApplication

import transit
from server import application, refresh_mobilni_archive, supabase_json, SUPABASE_URL, AUTH_SECRET


def refresh_loop():
    while True:
        try:
            transit.refresh()
            print('PID GTFS aktualizováno.', flush=True)
            time.sleep(6 * 3600)
        except Exception as error:
            print(f'Aktualizace GTFS selhala: {type(error).__name__}', flush=True)
            time.sleep(300)


def start_import(_worker):
    threading.Thread(target=refresh_loop, daemon=True).start()
    threading.Thread(target=refresh_mobilni_archive,
                     args=(supabase_json, SUPABASE_URL, AUTH_SECRET), daemon=True).start()


class RenderApp(BaseApplication):
    def load_config(self):
        self.cfg.set('bind', '0.0.0.0:' + os.getenv('PORT', '10000'))
        self.cfg.set('workers', 1)
        self.cfg.set('threads', 6)
        self.cfg.set('post_worker_init', start_import)

    def load(self):
        return application


if __name__ == '__main__':
    RenderApp().run()
