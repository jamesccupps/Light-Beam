// Beam's work agent (Beam 1.46). The user, 2026-12-03: "a beam for work part of this app, for computers like the security
// desktop and things like that, where I don't want them to be able to message or see my computers"; then "the current
// standing rules dont apply, this is a seperate work only app, different than the current beam one, you have permission
// to build the system level" and "i want it connected to and controllable from the current app, that way i dont have a
// bunch of different apps to open". So: a Windows service (LocalSystem, from boot, whether or not anyone signs in) on each
// work PC, signed in to his Beam as a work PC (platform `work`: it sees nothing of his), controlled from his Beam apps.
// It never has a window of its own; what it does is in %ProgramData%\BeamWork\logs\agent.log (never a command, its output
// or a secret). Plan: Beam-dev\plan\work-pcs-1203.md.
//
//   BeamWork.exe install --server <Beam's address> --key <enrollment key> [--name <name>]   (as an administrator)
//   BeamWork.exe uninstall
//   BeamWork.exe service      (Windows' service manager runs this)
//   BeamWork.exe console      (the same agent in the foreground, for tests: BEAMWORK_DATA, BEAMWORK_TEST=1)
using System;
using System.ServiceProcess;

namespace BeamWork
{
    static class Program
    {
        static int Main(string[] args)
        {
            string mode = args.Length > 0 ? args[0].ToLowerInvariant() : "";
            try
            {
                switch (mode)
                {
                    case "install": return Install.Run(args);
                    case "uninstall": return Install.Remove(args);
                    case "service": ServiceBase.Run(new AgentService()); return 0;
                    case "console": return Agent.RunConsole();
                    case "helper": return args.Length > 1 ? Rfb.RunHelper(args[1]) : 2; // (the screen, started by the service)
                    case "version": Console.WriteLine(Version.Text); return 0;
                    case "security": // (1.6.0) what it reports for the hub, now (Windows Update's too): the baseline is kept only in test mode
                    {
                        var d = new System.Collections.Generic.Dictionary<string, object>();
                        Security.AddTo(d, Agent.TestMode, true);
                        Console.WriteLine(Json.Stringify(d));
                        return 0;
                    }
                    default:
                        Console.WriteLine("Beam's work agent " + Version.Text + "\n\n" +
                            "  BeamWork.exe install --server <Beam's address> --key <enrollment key> [--name <name>]\n" +
                            "  BeamWork.exe uninstall\n\n" +
                            "Run it as an administrator, or as an ESET PROTECT Run Command task. The key comes from Beam: Settings, Work PCs, Add work PCs.");
                        return mode.Length == 0 ? 0 : 2;
                }
            }
            catch (Exception ex)
            {
                Console.Error.WriteLine("Beam's work agent: " + ex.Message);
                Log.Error("main (" + mode + ")", ex);
                return 1;
            }
        }
    }

    sealed class AgentService : ServiceBase
    {
        Agent agent;

        public AgentService()
        {
            ServiceName = Install.ServiceName;
            CanStop = true;
            CanShutdown = true;
        }

        protected override void OnStart(string[] args)
        {
            agent = new Agent(Config.Load(), false);
            agent.Start();
        }

        protected override void OnStop() { if (agent != null) agent.Stop("the service is stopping"); }
        protected override void OnShutdown() { if (agent != null) agent.Stop("Windows is shutting down"); }
    }
}
