package main

import (
	"flag"
	"fmt"
	"log"
	"net/http"
	"os"
	"os/signal"
	"syscall"
	"time"

	"siliconworld/internal/gamecore"
	"siliconworld/internal/gateway"
	"siliconworld/internal/startup"
)

func main() {
	cfgPath := flag.String("config", "config.yaml", "path to config file")
	mapCfgPath := flag.String("map-config", "map.yaml", "path to map config file")
	flag.Parse()

	rt, err := startup.LoadRuntime(*cfgPath, *mapCfgPath)
	if err != nil {
		log.Fatalf("load runtime: %v", err)
	}
	sess := rt.Current()

	primary := sess.Maps.PrimaryPlanet()
	primarySize := "unknown"
	if primary != nil {
		primarySize = fmt.Sprintf("%dx%d", primary.Width, primary.Height)
	}

	log.Printf("SiliconWorld server starting")
	log.Printf("  players: %d", len(sess.Config.Players))
	log.Printf("  tick rate: %d/s", sess.Core.TickRate())
	log.Printf("  systems: %d", len(sess.Maps.SystemOrder))
	log.Printf("  primary planet: %s", primarySize)
	log.Printf("  port: %d", sess.Config.Server.Port)
	log.Printf("  data dir: %s", sess.Config.Server.DataDir)

	// 战况录制（battle_record_path 非空时）：写未过滤事件流 + 周期全场状态采样，
	// 供离线回放与解说视频渲染；不录制时零开销。
	if path := sess.Config.Server.BattleRecordPath; path != "" {
		rec, err := gamecore.NewBattleRecorder(path, sess.Config.Server.BattleRecordIntervalTicks)
		if err != nil {
			log.Fatalf("battle recorder: %v", err)
		}
		sess.Core.SetRecorder(rec)
		defer func() {
			if err := rec.Close(); err != nil {
				log.Printf("battle recorder close: %v", err)
			}
		}()
		log.Printf("  battle record: %s", path)
	}

	srv := gateway.New(rt)

	// F1：tick 循环与 autosave 由 Runtime 持有，热重置后自动指向新局。
	rt.Start()

	httpSrv := &http.Server{
		Addr:         fmt.Sprintf(":%d", sess.Config.Server.Port),
		Handler:      srv.Handler(),
		ReadTimeout:  10 * time.Second,
		WriteTimeout: 0,
		IdleTimeout:  120 * time.Second,
	}

	go func() {
		log.Printf("HTTP listening on %s", httpSrv.Addr)
		if err := httpSrv.ListenAndServe(); err != nil && err != http.ErrServerClosed {
			log.Fatalf("http server: %v", err)
		}
	}()

	quit := make(chan os.Signal, 1)
	signal.Notify(quit, syscall.SIGINT, syscall.SIGTERM)
	<-quit

	log.Println("shutting down...")
	rt.Stop()
	log.Println("done")
}
